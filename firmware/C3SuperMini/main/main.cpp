#include "history_record.h"
#include "chip_temperature.h"

#include <cstdio>
#include <cstdlib>
#include <memory>

#include "cJSON.h"
#include "driver/uart.h"
#include "esp_app_desc.h"
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_partition.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs_flash.h"

namespace {

constexpr uart_port_t kUart = UART_NUM_1;
constexpr int kTx = 4;
constexpr int kRx = 5;
constexpr uint32_t kMinStartDelayMs = 0;
constexpr uint32_t kMaxStartDelayMs = 2000;
constexpr uint32_t kLegacyHistory = 24;
constexpr uint32_t kExpandedHistory = 48;
constexpr uint32_t kExpandedResultsSize = 0xf0000;
uint32_t historyCapacity = kLegacyHistory;
uint32_t historyOrigin = 0;
constexpr char kApName[] = "FPVZasechka-C3";
struct WifiSettings {
    char ssid[33] = "FPVZasechka-C3";
    char password[64] = "zasechka32";
};
WifiSettings wifiSettings;
bool wifiRestartPending = false;
constexpr char kTag[] = "FPVZasechka";

extern const char panelStart[] asm("_binary_panel_html_start");
extern const char panelEnd[] asm("_binary_panel_html_end");

SemaphoreHandle_t mutex;
SemaphoreHandle_t historyMutex;
TaskHandle_t storageTaskHandle;
nvs_handle_t configStore;
nvs_handle_t resultStore;
struct SavedConfig {
    Config settings;
    uint8_t formatMode = 0;
};
Config config;
uint8_t configuredFormat = 0;
uint8_t activeFormat = 0;
Race race;
uint32_t countdownEndUs = 0;
int c3Temperature = INT16_MIN;
RssiTrace raceTrace;
uint32_t firstGateMs[kPilots] = {};
AutoCalibration calibration;
enum RaceState { idle, active, finished };
RaceState raceState = idle;
bool storePending = false;
bool storeError = false;
bool configChanged = true;
bool resultDeleted = false;
uint32_t latestRaceId = 0;
uint32_t clearedThrough = 0;
uint32_t raceStartGaps = 0;

struct LivePilot {
    c5host::GateDetector detector;
    uint32_t lastArrivalUs = 0;
    uint32_t windowUs = 0;
    uint32_t serial = 0;
    uint16_t peak = 0;
    uint16_t lastPeak = 0;
    bool ready = false;
    bool sampled = false;
};
LivePilot live[kPilots];
uint32_t packetArrivalUs = 0;

constexpr size_t kScanMax = 64;
constexpr uint32_t kScanSettleUs = 220000;
constexpr uint32_t kScanDwellUs = 720000;
struct ChannelSurvey {
    uint16_t frequencies[kScanMax] = {};
    uint32_t sum[kScanMax] = {};
    uint32_t count[kScanMax] = {};
    uint16_t peak[kScanMax] = {};
    size_t size = 0;
    size_t offset = 0;
    uint32_t started = 0;
    bool running = false;
    bool batchStarted = false;
};
ChannelSurvey survey;

uint32_t clockUs() { return static_cast<uint32_t>(esp_timer_get_time()); }

class Lock {
public:
    explicit Lock(SemaphoreHandle_t handle = mutex) : handle_(handle) { xSemaphoreTake(handle_, portMAX_DELAY); }
    ~Lock() { xSemaphoreGive(handle_); }
    Lock(const Lock&) = delete;
    Lock& operator=(const Lock&) = delete;

private:
    SemaphoreHandle_t handle_;
};

void writeLink(void*, const uint8_t* bytes, size_t count) {
    uart_write_bytes(kUart, bytes, count);
}

void onSample(void*, const c5host::Sample& sample) {
    if (survey.running) {
        const size_t index = survey.offset + sample.slot;
        if (survey.batchStarted && index < survey.size && packetArrivalUs - survey.started >= kScanSettleUs) {
            survey.sum[index] += sample.rssi;
            ++survey.count[index];
            survey.peak[index] = std::max(survey.peak[index], sample.rssi);
        }
        return;
    }
    auto& pilot = live[sample.slot];
    if (!config.pilots[sample.slot].frequency) return;
    if (pilot.sampled && packetArrivalUs - pilot.lastArrivalUs > 500000) {
        pilot = {};
        const auto& settings = config.pilots[sample.slot];
        pilot.detector.setThresholds(settings.enter, settings.exit);
        if (raceState == active) race.interrupted = true;
    }
    pilot.sampled = true;
    pilot.lastArrivalUs = packetArrivalUs;
    uint32_t passUs;
    const bool passed = pilot.detector.push(sample.rssi, sample.timeUs, &passUs);
    if (packetArrivalUs - pilot.windowUs >= 100000) {
        pilot.lastPeak = pilot.peak;
        pilot.peak = 0;
        pilot.windowUs = packetArrivalUs;
    }
    pilot.peak = std::max(pilot.peak, pilot.detector.filtered());
    if (raceState == active && race.isRacer(sample.slot)) {
        const int32_t elapsedUs = static_cast<int32_t>(sample.timeUs - race.startUs);
        if (elapsedUs >= 0 && static_cast<uint32_t>(elapsedUs) < race.config.durationMs * 1000) {
            raceTrace.record(sample.slot, static_cast<uint32_t>(elapsedUs) / 1000, pilot.detector.filtered());
        }
    }
    if (calibration.pilot == sample.slot) {
        calibration.measure(pilot.detector.filtered(), packetArrivalUs);
    }
    if (passed && pilot.ready) {
        ++pilot.serial;
        if (raceState == active) {
            auto& lane = race.lanes[sample.slot];
            const bool hadPass = lane.hasPass;
            race.pass(sample.slot, passUs);
            if (!hadPass && lane.hasPass) firstGateMs[sample.slot] = (passUs - race.startUs + 500) / 1000;
        }
    }
    // Arm only after seeing the signal below Exit. This also applies after
    // a channel change, a dropout and the three-second start countdown.
    bool started = raceState != active || static_cast<int32_t>(sample.timeUs - race.startUs) >= 0;
    if (started && pilot.detector.filtered() <= config.pilots[sample.slot].exit) pilot.ready = true;
}

c5host::Link link(writeLink, onSample, nullptr);

void finishRace(uint32_t nowUs, bool manual) {
    const int32_t elapsedUs = static_cast<int32_t>(nowUs - race.startUs);
    race.elapsedMs = std::min(race.config.durationMs,
                              static_cast<uint32_t>(std::max<int32_t>(0, elapsedUs)) / 1000);
    race.stopped = manual;
    race.linkGaps = link.counters().seqGaps - raceStartGaps;
    raceState = finished;
    storePending = true;
    storeError = false;
    xTaskNotifyGive(storageTaskHandle);
}

void reloadLinkSettings() {
    uint16_t frequencies[kPilots];
    for (int i = 0; i < kPilots; ++i) {
        const auto& pilot = config.pilots[i];
        frequencies[i] = pilot.frequency;
        live[i] = {};
        live[i].detector.setThresholds(pilot.enter, pilot.exit);
    }
    link.setSlots(frequencies);
    link.setGain(config.gain);
}

void updateSurvey(uint32_t nowUs) {
    if (!survey.running) return;
    if (survey.batchStarted && nowUs - survey.started >= kScanDwellUs) {
        survey.offset = std::min(survey.size, survey.offset + kPilots);
        survey.batchStarted = false;
    }
    if (survey.offset >= survey.size) {
        survey.running = false;
        configChanged = true;
        return;
    }
    if (!survey.batchStarted) {
        uint16_t frequencies[kPilots] = {};
        for (size_t i = 0; i < kPilots && survey.offset + i < survey.size; ++i) {
            frequencies[i] = survey.frequencies[survey.offset + i];
        }
        link.setSlots(frequencies);
        survey.started = nowUs;
        survey.batchStarted = true;
    }
}

void radioTask(void*) {
    uint8_t buffer[512];
    ChipTemperature chipTemperature;
    chipTemperature.begin();
    link.begin(clockUs());
    while (true) {
        const int count = uart_read_bytes(kUart, buffer, sizeof(buffer), pdMS_TO_TICKS(3));
        const uint32_t nowUs = clockUs();
        const int temperature = chipTemperature.sample(nowUs);
        Lock lock;
        c3Temperature = temperature;
        updateSurvey(nowUs);
        if (configChanged && !survey.running) {
            reloadLinkSettings();
            configChanged = false;
        }
        // Send a changed slot list before consuming data queued for old slots.
        link.tick(nowUs);
        if (count > 0) {
            packetArrivalUs = nowUs;
            link.feed(buffer, count, nowUs);
        }
        calibration.tick(nowUs);
        if (raceState == active) {
            if (!link.online(nowUs) || !link.scanning()) race.interrupted = true;
            const int32_t elapsed = static_cast<int32_t>(nowUs - race.startUs);
            if (race.allFinished() ||
                elapsed >= static_cast<int32_t>(race.config.durationMs * 1000 + kFinishGraceUs)) {
                finishRace(nowUs, false);
            }
        }
    }
}

uint32_t resultSlot(uint32_t id) {
    const uint32_t slot = id % kLegacyHistory;
    if (historyCapacity == kLegacyHistory) return slot;

    // The first 24 IDs after the upgrade go into the new slots. The
    // preceding 24 keep their original keys and need no copy or rewrite.
    const uint32_t relative = (id % kExpandedHistory + kExpandedHistory - historyOrigin) % kExpandedHistory;
    return relative < kLegacyHistory ? slot + kLegacyHistory : slot;
}

void resultKey(uint32_t slot, char (&key)[8]) {
    snprintf(key, sizeof(key), "race%02u", static_cast<unsigned>(slot));
}

esp_err_t writeResult(uint32_t id, const void* data, size_t bytes) {
    char key[8];
    resultKey(resultSlot(id), key);
    const esp_err_t error = nvs_set_blob(resultStore, key, data, bytes);
    return error == ESP_OK ? nvs_commit(resultStore) : error;
}

void storageTask(void*) {
    auto snapshot = std::make_unique<HistoryRecord>();
    while (true) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        {
            Lock lock;
            snapshot->race = race;
            snapshot->trace = raceTrace;
            std::copy_n(firstGateMs, kPilots, snapshot->firstGateMs);
            snapshot->separateHoleshot = true;
            snapshot->formatMode = activeFormat;
        }
        while (true) {
            esp_err_t error;
            {
                Lock lock(historyMutex);
                error = writeResult(snapshot->race.id, snapshot.get(), sizeof(HistoryRecord));
            }
            {
                Lock lock;
                storeError = error != ESP_OK;
                if (!storeError) {
                    latestRaceId = snapshot->race.id;
                    storePending = false;
                    break;
                }
            }
            ESP_LOGE(kTag, "Result write failed: %s", esp_err_to_name(error));
            vTaskDelay(pdMS_TO_TICKS(3000));
        }
    }
}

using Json = std::unique_ptr<cJSON, decltype(&cJSON_Delete)>;
using JsonText = std::unique_ptr<char, decltype(&cJSON_free)>;
Json object() { return Json(cJSON_CreateObject(), cJSON_Delete); }
const cJSON* field(const cJSON* o, const char* key) { return cJSON_GetObjectItemCaseSensitive(o, key); }

esp_err_t sendJson(httpd_req_t* req, const cJSON* doc) {
    JsonText text(cJSON_PrintUnformatted(doc), cJSON_free);
    if (!text) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "JSON");
    httpd_resp_set_type(req, "application/json; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_sendstr(req, text.get());
}

esp_err_t bad(httpd_req_t* req, const char* message) {
    return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, message);
}

Json readJson(httpd_req_t* req) {
    if (!req->content_len || req->content_len > 4096) return Json(nullptr, cJSON_Delete);
    auto body = std::make_unique<char[]>(req->content_len + 1);
    size_t received = 0;
    while (received < req->content_len) {
        const int count = httpd_req_recv(req, body.get() + received, req->content_len - received);
        if (count <= 0) return Json(nullptr, cJSON_Delete);
        received += count;
    }
    body[received] = '\0';
    return Json(cJSON_ParseWithOpts(body.get(), nullptr, true), cJSON_Delete);
}

int integer(const cJSON* doc, const char* key, int low, int high) {
    const auto* val = field(doc, key);
    if (!cJSON_IsNumber(val) || val->valuedouble != val->valueint ||
        val->valueint < low || val->valueint > high) return -1;
    return val->valueint;
}

void pilotJson(cJSON* doc, const Pilot& pilot) {
    cJSON_AddStringToObject(doc, "name", pilot.name);
    cJSON_AddNumberToObject(doc, "freq", pilot.frequency);
    cJSON_AddNumberToObject(doc, "band", pilot.band);
    cJSON_AddNumberToObject(doc, "enter", pilot.enter / 4);
    cJSON_AddNumberToObject(doc, "exit", pilot.exit / 4);
    cJSON_AddBoolToObject(doc, "race", pilot.race);
}

esp_err_t getConfig(httpd_req_t* req) {
    Config settings;
    uint8_t formatMode;
    {
        Lock lock;
        settings = config;
        formatMode = configuredFormat;
    }
    auto doc = object();
    cJSON_AddNumberToObject(doc.get(), "formatMode", formatMode);
    cJSON_AddNumberToObject(doc.get(), "duration", settings.durationMs);
    cJSON_AddNumberToObject(doc.get(), "minimum", settings.minLapMs);
    cJSON_AddNumberToObject(doc.get(), "limit", settings.lapLimit);
    cJSON_AddNumberToObject(doc.get(), "gain", settings.gain);
    cJSON_AddBoolToObject(doc.get(), "gateStart", settings.firstPassStartsClock);
    auto* pilots = cJSON_AddArrayToObject(doc.get(), "pilots");
    for (const auto& pilot : settings.pilots) {
        auto* item = cJSON_CreateObject();
        cJSON_AddItemToArray(pilots, item);
        pilotJson(item, pilot);
    }
    return sendJson(req, doc.get());
}

bool parseConfig(const cJSON* doc, Config& settings) {
    const int duration = integer(doc, "duration", 1000, 3600000);
    const int minimum = integer(doc, "minimum", 100, duration);
    const int limit = integer(doc, "limit", 0, kMaxLaps);
    const int gain = integer(doc, "gain", 0, c5host::kMaxGain);
    const auto* start = field(doc, "gateStart");
    const auto* pilots = field(doc, "pilots");
    if (duration < 0 || minimum < 0 || limit < 0 || gain < 0 || !cJSON_IsBool(start) ||
        !cJSON_IsArray(pilots) || cJSON_GetArraySize(pilots) != kPilots) return false;
    settings.durationMs = duration;
    settings.minLapMs = minimum;
    settings.lapLimit = limit;
    settings.gain = gain;
    settings.firstPassStartsClock = cJSON_IsTrue(start);
    for (int i = 0; i < kPilots; ++i) {
        const auto* item = cJSON_GetArrayItem(pilots, i);
        const int frequency = integer(item, "freq", 0, c5host::kMaxMhz);
        const int band = integer(item, "band", 0, 255);
        const int enter = integer(item, "enter", 1, 255);
        const int exit = integer(item, "exit", 0, 254);
        const auto* name = field(item, "name");
        const auto* enabled = field(item, "race");
        auto& pilot = settings.pilots[i];
        if (frequency < 0 || (frequency > 0 && frequency < c5host::kMinMhz) ||
            band < 0 || exit < 0 || enter <= exit || !cJSON_IsBool(enabled) ||
            !cJSON_IsString(name) || strlen(name->valuestring) >= sizeof(pilot.name)) return false;
        for (int j = 0; j < i; ++j) {
            if (frequency && settings.pilots[j].frequency == frequency) return false;
        }
        strcpy(pilot.name, name->valuestring);
        pilot.frequency = frequency;
        pilot.band = band;
        pilot.enter = enter * 4;
        pilot.exit = exit * 4;
        pilot.race = cJSON_IsTrue(enabled);
    }
    return true;
}

bool saveConfig(const Config& settings, uint8_t formatMode) {
    const SavedConfig saved{settings, formatMode};
    return nvs_set_blob(configStore, "settings", &saved, sizeof(saved)) == ESP_OK &&
           nvs_commit(configStore) == ESP_OK;
}

esp_err_t setConfig(httpd_req_t* req) {
    if (wifiRestartPending) return bad(req, "busy");
    auto doc = readJson(req);
    Config settings;
    if (!doc || !parseConfig(doc.get(), settings)) return bad(req, "invalid-settings");
    const int formatMode = field(doc.get(), "formatMode") ? integer(doc.get(), "formatMode", 0, 4) : configuredFormat;
    if (formatMode < 0 || ((formatMode == 2 || formatMode == 3) && !settings.lapLimit)) return bad(req, "invalid-settings");
    if (formatMode == 1 || formatMode == 4) settings.lapLimit = 0;
    {
        Lock lock;
        if (raceState == active || calibration.busy() || survey.running) return bad(req, "busy");
    }
    if (!saveConfig(settings, formatMode)) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "flash");
    {
        Lock lock;
        config = settings;
        configuredFormat = formatMode;
        configChanged = true;
        calibration.phase = AutoCalibration::idle;
    }
    return getConfig(req);
}

void raceJson(cJSON* doc, const HistoryRecord& record, bool rawLaps) {
    const auto& item = record.race;
    cJSON_AddNumberToObject(doc, "id", item.id);
    cJSON_AddNumberToObject(doc, "date", item.unixTime);
    cJSON_AddNumberToObject(doc, "elapsed", item.elapsedMs);
    cJSON_AddNumberToObject(doc, "formatMode", record.formatMode);
    cJSON_AddNumberToObject(doc, "lapTarget", item.config.lapLimit);
    cJSON_AddNumberToObject(doc, "duration", item.config.durationMs);
    cJSON_AddNumberToObject(doc, "gaps", item.linkGaps);
    cJSON_AddBoolToObject(doc, "interrupted", item.interrupted);
    cJSON_AddBoolToObject(doc, "stopped", item.stopped);
    auto* pilots = cJSON_AddArrayToObject(doc, "pilots");
    for (int i = 0; i < kPilots; ++i) {
        if (!item.isRacer(i)) continue;
        auto* pilot = cJSON_CreateObject();
        cJSON_AddItemToArray(pilots, pilot);
        cJSON_AddNumberToObject(pilot, "slot", i);
        pilotJson(pilot, item.config.pilots[i]);
        const auto& lane = item.lanes[i];
        if (record.hasHoleshot(i)) {
            cJSON_AddNumberToObject(pilot, "holeshot", record.firstGateMs[i]);
        }
        auto* laps = cJSON_AddArrayToObject(pilot, "laps");
        char selection[kMaxLaps + 1] = {};
        for (int lap = 0; lap < lane.count; ++lap) {
            const bool excluded = record.lapExcluded(i, lap);
            selection[lap] = excluded ? '0' : '1';
            if (rawLaps || !excluded) cJSON_AddItemToArray(laps, cJSON_CreateNumber(lane.lapMs[lap]));
        }
        if (rawLaps) cJSON_AddStringToObject(pilot, "selection", selection);
    }
}

struct LiveSnapshot {
    uint16_t rssi;
    uint16_t peak;
    uint32_t passes;
    bool inside;
    bool visible;
    uint16_t laps;
    uint32_t last;
    uint32_t best;
    bool hasHoleshot;
    uint32_t holeshot;
};

constexpr char kPictureOrigin[] = "https://pvisual.fpvs.workers.dev";

bool pictureOriginAllowed(httpd_req_t* req) {
    char origin[sizeof(kPictureOrigin)];
    if (httpd_req_get_hdr_value_str(req, "Origin", origin, sizeof(origin)) != ESP_OK ||
        strcmp(origin, kPictureOrigin) != 0) return false;
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", kPictureOrigin);
    httpd_resp_set_hdr(req, "Vary", "Origin");
    return true;
}

esp_err_t pictureOptions(httpd_req_t* req) {
    if (!pictureOriginAllowed(req)) return httpd_resp_send_err(req, HTTPD_403_FORBIDDEN, "Origin");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Private-Network", "true");
    httpd_resp_set_status(req, "204 No Content");
    return httpd_resp_send(req, nullptr, 0);
}

esp_err_t picture(httpd_req_t* req) {
    if (!pictureOriginAllowed(req)) return httpd_resp_send_err(req, HTTPD_403_FORBIDDEN, "Origin");
    auto doc = object();
    {
        Lock lock;
        const bool hasRace = raceState != idle;
        const auto& settings = raceState == active ? race.config : config;
        const unsigned format = hasRace ? activeFormat : configuredFormat;
        const uint32_t nowUs = clockUs();
        const int32_t elapsedUs = hasRace ? static_cast<int32_t>(nowUs - race.startUs) : 0;
        const bool waiting = raceState == active && elapsedUs < 0;
        const uint32_t elapsed = raceState == finished ? race.elapsedMs
            : raceState == active && !waiting ? static_cast<uint32_t>(elapsedUs / 1000) : 0;
        cJSON_AddNumberToObject(doc.get(), "id", race.id);
        cJSON_AddNumberToObject(doc.get(), "format", format ? format : settings.lapLimit ? 3 : 1);
        cJSON_AddNumberToObject(doc.get(), "limit", hasRace ? race.config.lapLimit : settings.lapLimit);
        cJSON_AddNumberToObject(doc.get(), "duration", hasRace ? race.config.durationMs : settings.durationMs);
        cJSON_AddNumberToObject(doc.get(), "elapsed", elapsed);
        cJSON_AddNumberToObject(doc.get(), "state", raceState);
        cJSON_AddBoolToObject(doc.get(), "waiting", waiting);
        if (waiting) {
            const int32_t countdownUs = static_cast<int32_t>(countdownEndUs - nowUs);
            if (countdownUs > 0) cJSON_AddNumberToObject(doc.get(), "countdownInMs", (countdownUs + 999) / 1000);
        }
        auto* pilots = cJSON_AddArrayToObject(doc.get(), "pilots");
        for (int i = 0; i < kPilots; ++i) {
            const auto& pilot = settings.pilots[i];
            if (!pilot.race || !pilot.frequency) continue;
            const auto& lane = race.lanes[i];
            auto* item = cJSON_CreateObject();
            cJSON_AddItemToArray(pilots, item);
            cJSON_AddNumberToObject(item, "slot", i);
            cJSON_AddStringToObject(item, "name", pilot.name);
            cJSON_AddNumberToObject(item, "freq", pilot.frequency);
            cJSON_AddNumberToObject(item, "band", pilot.band);
            const auto& racePilot = race.config.pilots[i];
            auto* laps = cJSON_AddArrayToObject(item, "laps");
            if (hasRace && racePilot.frequency == pilot.frequency && racePilot.band == pilot.band &&
                strcmp(racePilot.name, pilot.name) == 0) {
                if (lane.hasPass) {
                    cJSON_AddNumberToObject(item, "gateAge", (nowUs - lane.lastPassUs) / 1000.0);
                }
                for (int lap = 0; lap < lane.count; ++lap) {
                    cJSON_AddItemToArray(laps, cJSON_CreateNumber(lane.lapMs[lap]));
                }
            }
        }
    }
    return sendJson(req, doc.get());
}

esp_err_t getLive(httpd_req_t* req) {
    auto doc = object();
    LiveSnapshot snapshots[kPilots] = {};
    char receiverState[12];
    char receiverVersion[24];
    int localTemperature, receiverTemperature;
    bool online, scanning, pending, storageError, deleted;
    unsigned gaps, packets, firmware, id, raceMode, countdown, msLeft, duration;
    int32_t startInMs = 0;
    uint32_t countdownInMs = 0;
    bool waitingForStart = false;
    unsigned calPhase, calSlot, calFloor, calPasses, calEnter, calExit;
    {
        Lock lock;
        const uint32_t nowUs = clockUs();
        online = link.online(nowUs);
        localTemperature = c3Temperature;
        receiverTemperature = link.temperature(nowUs);
        scanning = link.scanning() && !configChanged;
        firmware = link.firmware();
        snprintf(receiverState, sizeof(receiverState), "%s", link.state());
        snprintf(receiverVersion, sizeof(receiverVersion), "%s", online ? link.firmwareVersion() : "");
        gaps = link.counters().seqGaps;
        packets = link.counters().badRecords;
        id = race.id;
        pending = storePending;
        storageError = storeError;
        deleted = resultDeleted;
        raceMode = raceState;
        countdown = 0;
        msLeft = config.durationMs;
        duration = raceState == idle ? config.durationMs : race.config.durationMs;
        if (raceState == active) {
            const int32_t elapsed = static_cast<int32_t>(nowUs - race.startUs);
            waitingForStart = elapsed < 0;
            if (waitingForStart) {
                const int32_t remaining = static_cast<int32_t>(countdownEndUs - nowUs);
                if (remaining > 0) {
                    countdownInMs = (remaining + 999) / 1000;
                    countdown = (remaining + 999999) / 1000000;
                }
            } else {
                startInMs = -elapsed / 1000;
                msLeft = race.config.durationMs - std::min(race.config.durationMs, uint32_t(elapsed / 1000));
            }
        } else if (raceState == finished) {
            msLeft = race.config.durationMs - race.elapsedMs;
        }
        calPhase = calibration.phase;
        calSlot = calibration.pilot;
        calFloor = calibration.floor / 4;
        calPasses = calibration.peakCount;
        calEnter = calibration.proposedEnter / 4;
        calExit = calibration.proposedExit / 4;
        for (int i = 0; i < kPilots; ++i) {
            const auto& signal = live[i];
            const auto& lane = race.lanes[i];
            auto& out = snapshots[i];
            out.rssi = signal.detector.filtered() / 4;
            out.peak = std::max(signal.peak, signal.lastPeak) / 4;
            out.inside = signal.detector.inside();
            out.passes = signal.serial;
            out.visible = scanning && signal.sampled && nowUs - signal.lastArrivalUs < 600000;
            out.hasHoleshot = race.id && !race.config.firstPassStartsClock && lane.hasPass;
            out.holeshot = firstGateMs[i];
            out.laps = lane.count;
            out.last = lane.count ? lane.lapMs[lane.count - 1] : 0;
            out.best = lane.count ? *std::min_element(lane.lapMs, lane.lapMs + lane.count) : 0;
        }
    }
    cJSON_AddBoolToObject(doc.get(), "online", online);
    cJSON_AddBoolToObject(doc.get(), "scanning", scanning);
    cJSON_AddStringToObject(doc.get(), "receiver", receiverState);
    cJSON_AddNumberToObject(doc.get(), "firmware", firmware);
    cJSON_AddStringToObject(doc.get(), "c3Version", esp_app_get_description()->version);
    cJSON_AddStringToObject(doc.get(), "c5Version", receiverVersion);
    if (localTemperature != INT16_MIN) cJSON_AddNumberToObject(doc.get(), "c3Temperature", localTemperature / 10.0);
    if (receiverTemperature != INT16_MIN) cJSON_AddNumberToObject(doc.get(), "c5Temperature", receiverTemperature / 10.0);
    cJSON_AddNumberToObject(doc.get(), "gaps", gaps);
    cJSON_AddNumberToObject(doc.get(), "bad", packets);
    cJSON_AddNumberToObject(doc.get(), "id", id);
    cJSON_AddNumberToObject(doc.get(), "state", raceMode);
    cJSON_AddNumberToObject(doc.get(), "countdown", countdown);
    cJSON_AddNumberToObject(doc.get(), "countdownInMs", countdownInMs);
    cJSON_AddBoolToObject(doc.get(), "waitingForStart", waitingForStart);
    if (!waitingForStart) cJSON_AddNumberToObject(doc.get(), "startInMs", startInMs);
    cJSON_AddNumberToObject(doc.get(), "duration", duration);
    cJSON_AddNumberToObject(doc.get(), "left", msLeft);
    cJSON_AddBoolToObject(doc.get(), "pending", pending);
    cJSON_AddBoolToObject(doc.get(), "storeError", storageError);
    cJSON_AddBoolToObject(doc.get(), "deleted", deleted);
    auto* cal = cJSON_AddObjectToObject(doc.get(), "cal");
    cJSON_AddNumberToObject(cal, "phase", calPhase);
    cJSON_AddNumberToObject(cal, "slot", calSlot);
    cJSON_AddNumberToObject(cal, "floor", calFloor);
    cJSON_AddNumberToObject(cal, "passes", calPasses);
    cJSON_AddNumberToObject(cal, "enter", calEnter);
    cJSON_AddNumberToObject(cal, "exit", calExit);
    auto* pilots = cJSON_AddArrayToObject(doc.get(), "pilots");
    for (const auto& signal : snapshots) {
        auto* pilot = cJSON_CreateObject();
        cJSON_AddItemToArray(pilots, pilot);
        if (signal.visible) {
            cJSON_AddNumberToObject(pilot, "rssi", signal.rssi);
            cJSON_AddNumberToObject(pilot, "peak", signal.peak);
        }
        cJSON_AddBoolToObject(pilot, "inside", signal.visible && signal.inside);
        cJSON_AddNumberToObject(pilot, "passes", signal.passes);
        if (signal.hasHoleshot) cJSON_AddNumberToObject(pilot, "holeshot", signal.holeshot);
        cJSON_AddNumberToObject(pilot, "laps", signal.laps);
        cJSON_AddNumberToObject(pilot, "last", signal.last);
        cJSON_AddNumberToObject(pilot, "best", signal.best);
    }
    return sendJson(req, doc.get());
}

const char* startRace(uint64_t date) {
    Lock lock;
    const uint32_t nowUs = clockUs();
    if (raceState == active || storePending || calibration.busy() || survey.running) return "busy";
    if (configChanged || !link.online(nowUs) || !link.scanning()) return "receiver";
    bool hasRacer = false;
    for (int i = 0; i < kPilots; ++i) {
        if (config.pilots[i].race && config.pilots[i].frequency) {
            if (!live[i].sampled || nowUs - live[i].lastArrivalUs >= 600000) return "receiver";
            hasRacer = true;
        }
    }
    if (!hasRacer) return "no-pilots";
    const uint32_t delayMs = kMinStartDelayMs + esp_random() % (kMaxStartDelayMs - kMinStartDelayMs + 1);
    countdownEndUs = nowUs + kCountdownUs;
    race.start(latestRaceId + 1, nowUs, date, config, delayMs * 1000);
    activeFormat = configuredFormat ? configuredFormat : (config.lapLimit ? 3 : 1);
    for (auto& peaks : raceTrace.peaks) std::fill_n(peaks, kTraceBins, 0);
    std::fill_n(raceTrace.used, kPilots, 0);
    std::fill_n(firstGateMs, kPilots, 0);
    raceTrace.stepMs = std::max<uint32_t>(100, (config.durationMs + kTraceBins - 1) / kTraceBins);
    resultDeleted = false;
    raceStartGaps = link.counters().seqGaps;
    raceState = active;
    for (auto& signal : live) signal.ready = false;
    return nullptr;
}

esp_err_t raceAction(httpd_req_t* req) {
    if (wifiRestartPending) return bad(req, "busy");
    auto doc = readJson(req);
    const auto* action = field(doc.get(), "action");
    if (!cJSON_IsString(action)) return bad(req, "action");
    if (!strcmp(action->valuestring, "start")) {
        const auto* date = field(doc.get(), "date");
        const uint64_t now = cJSON_IsNumber(date) && date->valuedouble >= 0 &&
                             date->valuedouble < 4102444800.0 ? uint64_t(date->valuedouble) : 0;
        if (const char* error = startRace(now)) return bad(req, error);
    } else if (!strcmp(action->valuestring, "stop")) {
        Lock lock;
        if (raceState == active) {
            const uint32_t nowUs = clockUs();
            if (static_cast<int32_t>(nowUs - race.startUs) >= 0) finishRace(nowUs, true);
            else {
                raceState = idle;
                race.id = 0;
            }
        }
    } else {
        return bad(req, "action");
    }
    return getLive(req);
}

esp_err_t phoneVisualOptions(httpd_req_t* req) {
    if (!pictureOriginAllowed(req)) return httpd_resp_send_err(req, HTTPD_403_FORBIDDEN, "Origin");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "POST");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type, X-PhoneVisual");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Private-Network", "true");
    httpd_resp_set_status(req, "204 No Content");
    return httpd_resp_send(req, nullptr, 0);
}

esp_err_t phoneVisualCommand(httpd_req_t* req) {
    char header[2];
    if (!pictureOriginAllowed(req) ||
        httpd_req_get_hdr_value_str(req, "X-PhoneVisual", header, sizeof(header)) != ESP_OK ||
        strcmp(header, "1") != 0) {
        return httpd_resp_send_err(req, HTTPD_403_FORBIDDEN, "Origin");
    }
    char command[16];
    if (httpd_req_get_url_query_str(req, command, sizeof(command)) != ESP_OK) return bad(req, "command");
    if (!strcmp(command, "read") && req->content_len == 0) return getConfig(req);
    if (!strcmp(command, "settings")) return setConfig(req);
    if (!strcmp(command, "race")) return raceAction(req);
    return bad(req, "command");
}

const char* updateCalibration(const char* action, int slot) {
    Lock lock;
    const auto nowUs = clockUs();
    if (raceState == active || survey.running) return "busy";
    if (!strcmp(action, "cancel")) {
        calibration.phase = AutoCalibration::idle;
    } else if (!strcmp(action, "ambient")) {
        if (slot < 0 || !config.pilots[slot].frequency) return "no-pilots";
        if (configChanged || !link.online(nowUs) || !link.scanning() ||
            !live[slot].sampled || nowUs - live[slot].lastArrivalUs >= 600000) return "receiver";
        calibration.begin(slot, nowUs);
    } else if (!strcmp(action, "fly") && calibration.phase == AutoCalibration::ready) {
        if (!link.online(nowUs) || !link.scanning()) return "receiver";
        calibration.fly(nowUs);
    } else if (!strcmp(action, "finish") && calibration.phase == AutoCalibration::flying) {
        calibration.finish();
    } else {
        return "action";
    }
    return nullptr;
}

esp_err_t calAction(httpd_req_t* req) {
    if (wifiRestartPending) return bad(req, "busy");
    auto doc = readJson(req);
    const auto* action = field(doc.get(), "action");
    if (!cJSON_IsString(action)) return bad(req, "action");
    if (const char* error = updateCalibration(action->valuestring, integer(doc.get(), "slot", 0, kPilots - 1))) {
        return bad(req, error);
    }
    return getLive(req);
}

bool readHistorySlot(uint32_t slot, HistoryRecord& item) {
    char key[8];
    resultKey(slot, key);
    size_t bytes = sizeof(item);
    return nvs_get_blob(resultStore, key, &item, &bytes) == ESP_OK &&
           item.accept(bytes) && item.race.id && item.race.id % kLegacyHistory == slot % kLegacyHistory;
}

bool readResult(uint32_t id, HistoryRecord& item) {
    Lock lock(historyMutex);
    return id > clearedThrough && readHistorySlot(resultSlot(id), item) && item.visible(id);
}

esp_err_t history(httpd_req_t* req) {
    auto item = std::make_unique<HistoryRecord>();
    auto doc = object();
    char query[40], value[16];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
        httpd_query_key_value(query, "id", value, sizeof(value)) == ESP_OK) {
        char* end;
        const unsigned long id = strtoul(value, &end, 10);
        if (*end || !id || !readResult(id, *item)) {
            return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "race");
        }
        char slotText[8], editText[4];
        const bool hasSlot = httpd_query_key_value(query, "slot", slotText, sizeof(slotText)) == ESP_OK;
        const bool edit = httpd_query_key_value(query, "edit", editText, sizeof(editText)) == ESP_OK &&
                          !strcmp(editText, "1");
        raceJson(doc.get(), *item, hasSlot || edit);
        if (edit) cJSON_AddNumberToObject(doc.get(), "lapRevision", item->lapRevision);
        cJSON_AddStringToObject(doc.get(), "title", item->title);
        cJSON_AddStringToObject(doc.get(), "notes", item->notes);
        cJSON_AddBoolToObject(doc.get(), "hasTrace", item->trace.stepMs != 0);
        if (item->trace.stepMs && hasSlot) {
            char* tail;
            const auto slot = strtoul(slotText, &tail, 10);
            if (*slotText && !*tail && slot < kPilots && item->race.isRacer(slot)) {
                const auto bins = std::min<int>(item->trace.used[slot], kTraceBins);
                auto hex = std::make_unique<char[]>(bins * 2 + 1);
                constexpr char digits[] = "0123456789abcdef";
                for (int i = 0; i < bins; ++i) {
                    const auto peak = item->trace.peaks[slot][i];
                    hex[i * 2] = digits[peak >> 4];
                    hex[i * 2 + 1] = digits[peak & 15];
                }
                auto* trace = cJSON_AddObjectToObject(doc.get(), "trace");
                cJSON_AddStringToObject(trace, "peaks", hex.get());
                cJSON_AddNumberToObject(trace, "stepMs", item->trace.stepMs);
                cJSON_AddNumberToObject(trace, "origin", item->separateHoleshot ? item->firstGateMs[slot] : lapOrigin(item->race, item->race.lanes[slot]));
                cJSON_AddBoolToObject(trace, "canAdd", (!item->separateHoleshot && !item->race.config.firstPassStartsClock) || item->race.lanes[slot].hasPass);
            }
        }
    } else {
        auto* list = cJSON_AddArrayToObject(doc.get(), "races");
        uint32_t latest;
        {
            Lock lock;
            latest = latestRaceId;
        }
        for (uint32_t i = 0; i < historyCapacity && i < latest; ++i) {
            if (!readResult(latest - i, *item)) continue;
            auto* summary = cJSON_CreateObject();
            cJSON_AddItemToArray(list, summary);
            cJSON_AddNumberToObject(summary, "id", item->race.id);
            cJSON_AddStringToObject(summary, "title", item->title);
            cJSON_AddNumberToObject(summary, "date", item->race.unixTime);
            cJSON_AddNumberToObject(summary, "elapsed", item->race.elapsedMs);
            cJSON_AddBoolToObject(summary, "interrupted", item->race.interrupted);
        }
    }
    return sendJson(req, doc.get());
}

esp_err_t clearHistory(httpd_req_t* req) {
    uint32_t latest;
    {
        Lock lock;
        if (raceState == active || storePending) return bad(req, "busy");
        latest = latestRaceId;
    }
    {
        Lock lock(historyMutex);
        if (latest > clearedThrough) {
            if (nvs_set_u32(resultStore, "history-floor", latest) != ESP_OK ||
                nvs_commit(resultStore) != ESP_OK) {
                return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "flash");
            }
            clearedThrough = latest;
        }
    }
    {
        Lock lock;
        if (raceState == finished && race.id <= latest) resultDeleted = true;
    }
    return httpd_resp_sendstr(req, "{}");
}

esp_err_t editHistoryResult(httpd_req_t* req) {
    if (wifiRestartPending) return bad(req, "busy");
    auto doc = readJson(req);
    const auto* action = field(doc.get(), "action");
    if (cJSON_IsString(action) && !strcmp(action->valuestring, "clear-history")) {
        char type[40];
        if (httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof(type)) != ESP_OK ||
            strcmp(type, "application/json")) return bad(req, "action");
        return clearHistory(req);
    }
    const auto* idField = field(doc.get(), "id");
    if (!cJSON_IsString(action) || !cJSON_IsNumber(idField) ||
        idField->valuedouble < 1 || idField->valuedouble > UINT32_MAX) return bad(req, "action");
    const uint32_t id = static_cast<uint32_t>(idField->valuedouble);
    if (id != idField->valuedouble) return bad(req, "action");
    const bool remove = !strcmp(action->valuestring, "delete");
    const bool addLap = !strcmp(action->valuestring, "add-lap");
    const bool removeLap = !strcmp(action->valuestring, "remove-lap");
    const bool removeHoleshot = !strcmp(action->valuestring, "remove-holeshot");
    const bool judge = addLap || removeLap || removeHoleshot;
    const bool selectLaps = !strcmp(action->valuestring, "select-laps");
    if (!remove && !judge && !selectLaps && strcmp(action->valuestring, "edit")) return bad(req, "action");
    const int slot = judge ? integer(doc.get(), "slot", 0, kPilots - 1) : 0;
    const int value = (addLap || removeLap) ? integer(doc.get(), "value", 0, addLap ? 3600000 : kMaxLaps - 1) : 0;
    if (slot < 0 || value < 0) return bad(req, "invalid-lap");

    auto item = std::make_unique<HistoryRecord>();
    const auto* title = field(doc.get(), "title");
    const auto* notes = field(doc.get(), "notes");
    if (!remove && !judge && !selectLaps && (!cJSON_IsString(title) || strlen(title->valuestring) >= sizeof(item->title) ||
                    !cJSON_IsString(notes) || strlen(notes->valuestring) >= sizeof(item->notes))) {
        return bad(req, "history-length");
    }
    bool found;
    esp_err_t error = ESP_OK;
    {
        Lock lock(historyMutex);
        found = id > clearedThrough && readHistorySlot(resultSlot(id), *item) && item->visible(id);
        if (found && remove) {
            const DeletedResult tombstone{.id = id};
            error = writeResult(id, &tombstone, sizeof(tombstone));
        } else if (found && selectLaps) {
            const auto* selection = field(doc.get(), "selection");
            if (integer(doc.get(), "lapRevision", 0, INT_MAX) != item->lapRevision) return bad(req, "lap-conflict");
            size_t count = 0;
            for (int i = 0; i < kPilots; ++i) {
                if (item->race.isRacer(i)) count += item->race.lanes[i].count;
            }
            if (!cJSON_IsString(selection) || strlen(selection->valuestring) != count ||
                strspn(selection->valuestring, "01") != count) return bad(req, "invalid-lap");
            const char* next = selection->valuestring;
            for (int i = 0; i < kPilots; ++i) {
                auto& mask = item->excluded[i];
                std::fill_n(mask, sizeof(mask), 0);
                if (!item->race.isRacer(i)) continue;
                for (int lap = 0; lap < item->race.lanes[i].count; ++lap) {
                    if (*next++ == '0') mask[lap / 8] |= 1u << (lap % 8);
                }
            }
            ++item->lapRevision;
            error = writeResult(id, item.get(), sizeof(*item));
        } else if (found && removeHoleshot) {
            if (!item->trace.stepMs || !item->race.isRacer(slot) || !item->hasHoleshot(slot)) return bad(req, "invalid-lap");
            item->hiddenHoleshots |= 1u << slot;
            error = writeResult(id, item.get(), sizeof(*item));
        } else if (found && judge) {
            for (const auto bits : item->excluded[slot]) {
                if (bits) return bad(req, "lap-selection");
            }
            if (!item->trace.stepMs || !judgeLap(item->race, slot, addLap, value, item->separateHoleshot ? &item->firstGateMs[slot] : nullptr)) return bad(req, "invalid-lap");
            ++item->lapRevision;
            error = writeResult(id, item.get(), sizeof(*item));
        } else if (found) {
            strcpy(item->title, title->valuestring);
            strcpy(item->notes, notes->valuestring);
            error = writeResult(id, item.get(), sizeof(*item));
        }
    }
    if (!found) return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "race");
    if (error != ESP_OK) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "flash");
    if (remove) {
        Lock lock;
        if (raceState == finished && race.id == id) resultDeleted = true;
    }
    return httpd_resp_sendstr(req, "{}");
}

esp_err_t panel(httpd_req_t* req) {
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    return httpd_resp_send(req, panelStart, panelEnd - panelStart - 1);
}

bool validWifiSettings(const WifiSettings& settings) {
    const size_t ssidLength = strnlen(settings.ssid, sizeof(settings.ssid));
    const size_t passwordLength = strnlen(settings.password, sizeof(settings.password));
    if (!ssidLength || ssidLength > 32 || passwordLength < 8 || passwordLength > 63) return false;
    for (size_t i = 0; i < ssidLength; ++i) {
        const auto value = static_cast<unsigned char>(settings.ssid[i]);
        if (value < 32 || value == 127) return false;
    }
    for (size_t i = 0; i < passwordLength; ++i) {
        if (settings.password[i] < 32 || settings.password[i] > 126) return false;
    }
    return true;
}

esp_err_t getWifi(httpd_req_t* req) {
    Json doc(cJSON_CreateObject(), cJSON_Delete);
    if (!doc) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "memory");
    cJSON_AddStringToObject(doc.get(), "ssid", wifiSettings.ssid);
    return sendJson(req, doc.get());
}

void restartWifi(void*) {
    vTaskDelay(pdMS_TO_TICKS(1200));
    esp_restart();
}

esp_err_t setWifi(httpd_req_t* req) {
    char type[40];
    if (httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof(type)) != ESP_OK ||
        strcmp(type, "application/json")) return bad(req, "invalid-wifi");
    auto doc = readJson(req);
    const auto* ssid = field(doc.get(), "ssid");
    const auto* password = field(doc.get(), "password");
    if (!cJSON_IsString(ssid) || !cJSON_IsString(password) ||
        strlen(ssid->valuestring) > 32 || strlen(password->valuestring) > 63) {
        return bad(req, "invalid-wifi");
    }
    WifiSettings next = wifiSettings;
    strcpy(next.ssid, ssid->valuestring);
    if (password->valuestring[0]) strcpy(next.password, password->valuestring);
    if (!validWifiSettings(next)) return bad(req, "invalid-wifi");
    {
        Lock lock;
        if (raceState == active || calibration.busy() || storePending || wifiRestartPending || survey.running) return bad(req, "busy");
    }
    TaskHandle_t restartTask = nullptr;
    if (xTaskCreate([](void* arg) {
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            restartWifi(arg);
        }, "wifi-restart", 2048, nullptr, 4, &restartTask) != pdPASS) {
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "memory");
    }
    if (nvs_set_blob(configStore, "wifi-ap", &next, sizeof(next)) != ESP_OK ||
        nvs_commit(configStore) != ESP_OK) {
        vTaskDelete(restartTask);
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "flash");
    }
    wifiSettings = next;
    wifiRestartPending = true;
    const auto result = getWifi(req);
    xTaskNotifyGive(restartTask);
    return result;
}

void startWifi() {
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_ap();
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_AP));
    wifi_config_t ap = {};
    ap.ap.ssid_len = strlen(wifiSettings.ssid);
    memcpy(ap.ap.ssid, wifiSettings.ssid, ap.ap.ssid_len);
    memcpy(ap.ap.password, wifiSettings.password, strlen(wifiSettings.password));
    ap.ap.channel = 1;
    ap.ap.authmode = WIFI_AUTH_WPA2_PSK;
    ap.ap.max_connection = 4;
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap));
    ESP_ERROR_CHECK(esp_wifi_start());
}

esp_err_t scanChannels(httpd_req_t* req) {
    ChannelSurvey snapshot;
    if (req->method == HTTP_POST) {
        if (wifiRestartPending) return bad(req, "busy");
        char type[40];
        if (httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof(type)) != ESP_OK ||
            strcmp(type, "application/json")) return bad(req, "invalid-scan");
        auto doc = readJson(req);
        const auto* frequencies = field(doc.get(), "frequencies");
        const int length = cJSON_GetArraySize(frequencies);
        if (!cJSON_IsArray(frequencies) || length < 1 || length > static_cast<int>(kScanMax)) return bad(req, "invalid-scan");
        snapshot.size = length;
        for (int i = 0; i < length; ++i) {
            const auto* item = cJSON_GetArrayItem(frequencies, i);
            if (!cJSON_IsNumber(item) || item->valueint != item->valuedouble ||
                item->valueint < c5host::kMinMhz || item->valueint > c5host::kMaxMhz) return bad(req, "invalid-scan");
            for (int j = 0; j < i; ++j) {
                if (snapshot.frequencies[j] == item->valueint) return bad(req, "invalid-scan");
            }
            snapshot.frequencies[i] = item->valueint;
        }
        {
            Lock lock;
            if (raceState == active || calibration.busy() || storePending || survey.running || configChanged) return bad(req, "busy");
            if (!link.online(clockUs())) return bad(req, "receiver");
            snapshot.running = true;
            survey = snapshot;
        }
    } else {
        Lock lock;
        snapshot = survey;
    }
    auto result = object();
    cJSON_AddBoolToObject(result.get(), "running", snapshot.running);
    cJSON_AddNumberToObject(result.get(), "total", snapshot.size);
    cJSON_AddNumberToObject(result.get(), "done", snapshot.offset);
    if (!snapshot.running) {
        auto* list = cJSON_AddArrayToObject(result.get(), "channels");
        for (size_t i = 0; i < snapshot.size; ++i) {
            if (!snapshot.count[i]) continue;
            auto* channel = cJSON_CreateObject();
            cJSON_AddItemToArray(list, channel);
            cJSON_AddNumberToObject(channel, "freq", snapshot.frequencies[i]);
            cJSON_AddNumberToObject(channel, "rssi", snapshot.sum[i] / snapshot.count[i] / 4);
            cJSON_AddNumberToObject(channel, "peak", snapshot.peak[i] / 4);
        }
    }
    return sendJson(req, result.get());
}

void startHttp() {
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.stack_size = 8192;
    config.max_uri_handlers = 16;
    config.recv_wait_timeout = 2;
    config.send_wait_timeout = 2;
    config.lru_purge_enable = true;
    httpd_handle_t server;
    ESP_ERROR_CHECK(httpd_start(&server, &config));
    const httpd_uri_t routes[] = {
        { .uri = "/", .method = HTTP_GET, .handler = panel, .user_ctx = nullptr },
        { .uri = "/api/wifi", .method = HTTP_GET, .handler = getWifi, .user_ctx = nullptr },
        { .uri = "/api/wifi", .method = HTTP_POST, .handler = setWifi, .user_ctx = nullptr },
        { .uri = "/api/scan", .method = HTTP_GET, .handler = scanChannels, .user_ctx = nullptr },
        { .uri = "/api/scan", .method = HTTP_POST, .handler = scanChannels, .user_ctx = nullptr },
        { .uri = "/api/picture", .method = HTTP_GET, .handler = picture, .user_ctx = nullptr },
        { .uri = "/api/picture", .method = HTTP_OPTIONS, .handler = pictureOptions, .user_ctx = nullptr },
        { .uri = "/api/phonevisual", .method = HTTP_OPTIONS, .handler = phoneVisualOptions, .user_ctx = nullptr },
        { .uri = "/api/phonevisual", .method = HTTP_POST, .handler = phoneVisualCommand, .user_ctx = nullptr },
        { .uri = "/api/live", .method = HTTP_GET, .handler = getLive, .user_ctx = nullptr },
        { .uri = "/api/config", .method = HTTP_GET, .handler = getConfig, .user_ctx = nullptr },
        { .uri = "/api/config", .method = HTTP_POST, .handler = setConfig, .user_ctx = nullptr },
        { .uri = "/api/race", .method = HTTP_POST, .handler = raceAction, .user_ctx = nullptr },
        { .uri = "/api/cal", .method = HTTP_POST, .handler = calAction, .user_ctx = nullptr },
        { .uri = "/api/history", .method = HTTP_GET, .handler = history, .user_ctx = nullptr },
        { .uri = "/api/history", .method = HTTP_POST, .handler = editHistoryResult, .user_ctx = nullptr },
    };
    for (const auto& route : routes) ESP_ERROR_CHECK(httpd_register_uri_handler(server, &route));
}

} // namespace

extern "C" void app_main() {
    esp_err_t error = nvs_flash_init();
    if (error == ESP_ERR_NVS_NO_FREE_PAGES || error == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        error = nvs_flash_init();
    }
    ESP_ERROR_CHECK(error);
    ESP_ERROR_CHECK(nvs_flash_init_partition("results"));
    ESP_ERROR_CHECK(nvs_open("fpvgate", NVS_READWRITE, &configStore));
    ESP_ERROR_CHECK(nvs_open_from_partition("results", "fpvgate", NVS_READWRITE, &resultStore));
    auto saved = std::make_unique<SavedConfig>();
    size_t bytes = sizeof(SavedConfig);
    if (nvs_get_blob(configStore, "settings", saved.get(), &bytes) == ESP_OK &&
        (bytes == sizeof(Config) || bytes == sizeof(SavedConfig)) &&
        saved->settings.format == kConfigFormat) {
        config = saved->settings;
        if (bytes == sizeof(SavedConfig) && saved->formatMode <= 4) configuredFormat = saved->formatMode;
    } else config.pilots[0].frequency = 5658;
    if (nvs_get_u32(resultStore, "history-floor", &clearedThrough) == ESP_OK) latestRaceId = clearedThrough;
    const auto* results = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_NVS, "results");
    if (results && results->size >= kExpandedResultsSize) historyCapacity = kExpandedHistory;
    auto previous = std::make_unique<HistoryRecord>();
    for (uint32_t slot = 0; slot < historyCapacity; ++slot) {
        if (readHistorySlot(slot, *previous)) latestRaceId = std::max(latestRaceId, previous->race.id);
    }
    previous.reset();
    if (historyCapacity == kExpandedHistory) {
        const auto originStatus = nvs_get_u32(resultStore, "history-origin", &historyOrigin);
        if (originStatus == ESP_ERR_NVS_NOT_FOUND) {
            historyOrigin = (latestRaceId % kExpandedHistory + 1) % kExpandedHistory;
            ESP_ERROR_CHECK(nvs_set_u32(resultStore, "history-origin", historyOrigin));
            ESP_ERROR_CHECK(nvs_commit(resultStore));
        } else {
            ESP_ERROR_CHECK(originStatus);
            ESP_ERROR_CHECK(historyOrigin < kExpandedHistory ? ESP_OK : ESP_ERR_INVALID_STATE);
        }
    }

    mutex = xSemaphoreCreateMutex();
    historyMutex = xSemaphoreCreateMutex();
    configASSERT(mutex && historyMutex);
    uart_config_t uart = {};
    uart.baud_rate = c5host::kBaud;
    uart.data_bits = UART_DATA_8_BITS;
    uart.parity = UART_PARITY_DISABLE;
    uart.stop_bits = UART_STOP_BITS_1;
    uart.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
    uart.source_clk = UART_SCLK_DEFAULT;
    ESP_ERROR_CHECK(uart_param_config(kUart, &uart));
    ESP_ERROR_CHECK(uart_set_pin(kUart, kTx, kRx, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE));
    ESP_ERROR_CHECK(uart_driver_install(kUart, 16384, 1024, 0, nullptr, 0));
    if (xTaskCreate(storageTask, "results", 4096, nullptr, 4, &storageTaskHandle) != pdPASS ||
        xTaskCreate(radioTask, "c5-uart", 4096, nullptr, 10, nullptr) != pdPASS) abort();
    WifiSettings storedWifi;
    size_t wifiBytes = sizeof(storedWifi);
    if (nvs_get_blob(configStore, "wifi-ap", &storedWifi, &wifiBytes) == ESP_OK &&
        wifiBytes == sizeof(storedWifi) && validWifiSettings(storedWifi)) wifiSettings = storedWifi;
    startWifi();
    startHttp();
    ESP_LOGI(kTag, "%s: http://192.168.4.1", wifiSettings.ssid);
}
