#pragma once

#include <algorithm>
#include <cstdint>
#include <cstring>

#include "c5host.h"

constexpr int kPilots = c5host::kSlots;
constexpr int kMaxLaps = 128;
constexpr uint32_t kConfigFormat = 1;
constexpr uint32_t kResultFormat = 1;
constexpr uint32_t kCountdownUs = 3000000;
constexpr uint32_t kFinishGraceUs = 1000000;

struct Pilot {
    char name[81] = {};
    uint16_t frequency = 0;
    uint16_t enter = 288;
    uint16_t exit = 272;
    uint8_t band = 0;
    bool race = true;
};

struct Config {
    uint32_t format = kConfigFormat;
    uint32_t durationMs = 90000;
    uint32_t minLapMs = 3000;
    uint16_t lapLimit = 0;
    uint8_t gain = 30;
    bool firstPassStartsClock = true;
    Pilot pilots[kPilots];
};

struct PilotResult {
    uint32_t lapMs[kMaxLaps] = {};
    uint32_t lastPassUs = 0;
    uint16_t count = 0;
    bool hasPass = false;
};

struct Race {
    uint32_t format = kResultFormat;
    uint32_t id = 0;
    uint64_t unixTime = 0;
    uint32_t startUs = 0;
    uint32_t elapsedMs = 0;
    uint32_t linkGaps = 0;
    bool stopped = false;
    bool interrupted = false;
    Config config;
    PilotResult lanes[kPilots];

    void start(uint32_t raceId, uint32_t nowUs, uint64_t date, const Config& settings, uint32_t startDelayUs) {
        id = raceId;
        unixTime = date;
        startUs = nowUs + kCountdownUs + startDelayUs;
        elapsedMs = 0;
        linkGaps = 0;
        stopped = false;
        interrupted = false;
        config = settings;
        for (auto& lane : lanes) lane = {};
    }

    bool isRacer(int slot) const {
        return config.pilots[slot].race && config.pilots[slot].frequency;
    }

    bool pass(int slot, uint32_t peakUs) {
        const int32_t elapsedUs = static_cast<int32_t>(peakUs - startUs);
        const unsigned limit = config.lapLimit ? config.lapLimit : kMaxLaps;
        auto& lane = lanes[slot];
        if (!isRacer(slot) || elapsedUs < 0 ||
            static_cast<uint32_t>(elapsedUs) >= config.durationMs * 1000 ||
            lane.count >= limit) return false;
        if (!lane.hasPass) {
            lane.hasPass = true;
            lane.lastPassUs = peakUs;
            return false;
        }
        const uint32_t previous = lane.hasPass ? lane.lastPassUs : startUs;
        const uint32_t deltaUs = peakUs - previous;
        if (static_cast<int32_t>(deltaUs) < 0 || deltaUs < config.minLapMs * 1000) return false;
        lane.lapMs[lane.count++] = (deltaUs + 500) / 1000;
        lane.hasPass = true;
        lane.lastPassUs = peakUs;
        return true;
    }

    bool allFinished() const {
        const unsigned limit = config.lapLimit ? config.lapLimit : kMaxLaps;
        for (int i = 0; i < kPilots; ++i) {
            if (isRacer(i) && lanes[i].count < limit) return false;
        }
        return true;
    }
};

// 256 bins on the FPVGate UI scale; the detector uses the full 10-bit scale.
struct AutoCalibration {
    enum Phase { idle, ambient, ready, flying, result, failed };
    Phase phase = idle;
    int pilot = 0;
    uint32_t startUs = 0;
    uint32_t samples = 0;
    uint32_t bins[256] = {};
    uint16_t floor = 0;
    uint16_t peaks[24] = {};
    unsigned peakCount = 0;
    uint32_t riseUs = 0;
    uint16_t peak = 0;
    uint16_t proposedEnter = 0;
    uint16_t proposedExit = 0;

    void begin(int slot, uint32_t nowUs) {
        phase = ambient;
        pilot = slot;
        startUs = nowUs;
        samples = 0;
        floor = 0;
        peakCount = 0;
        peak = 0;
        std::memset(bins, 0, sizeof(bins));
    }

    bool busy() const { return phase == ambient || phase == ready || phase == flying; }

    void measure(uint16_t rssi, uint32_t nowUs) {
        if (phase == ambient) {
            ++bins[rssi / 4];
            ++samples;
        }
        if (phase != flying) return;
        if (peak) {
            peak = std::max(peak, rssi);
            if (rssi <= floor + 12) {
                if (nowUs - riseUs >= 20000 && peakCount < 24) peaks[peakCount++] = peak;
                peak = 0;
            }
        } else if (rssi >= floor + 40) {
            peak = rssi;
            riseUs = nowUs;
        }
    }

    void tick(uint32_t nowUs) {
        if (phase == ambient && nowUs - startUs >= 4000000) {
            if (samples < 80) {
                phase = failed;
                return;
            }
            const uint32_t target = (samples * 95 + 99) / 100;
            uint32_t seen = 0;
            for (unsigned i = 0; i < 256; ++i) {
                seen += bins[i];
                if (seen >= target) {
                    floor = i * 4 + 3;
                    break;
                }
            }
            phase = floor <= 983 ? ready : failed;
        }
        if (phase == flying && nowUs - startUs >= 90000000) finish();
    }

    void fly(uint32_t nowUs) {
        phase = flying;
        startUs = nowUs;
    }

    void finish() {
        if (!peakCount) {
            phase = failed;
            return;
        }
        std::sort(peaks, peaks + peakCount);
        const uint16_t range = peaks[peakCount / 3] - floor;
        proposedEnter = (floor + range * 60 / 100 + 3) & ~3;
        proposedExit = (floor + range * 35 / 100 + 3) & ~3;
        phase = result;
    }
};
