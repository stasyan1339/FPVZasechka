#pragma once

#include <cstddef>

#include "timing.h"

constexpr uint32_t kDeletedResultFormat = 0x44454c31;

struct DeletedResult {
    uint32_t format = kDeletedResultFormat;
    uint32_t id;
};

constexpr int kTraceBins = 896;

struct RssiTrace {
    uint32_t stepMs = 0;
    uint16_t used[kPilots] = {};
    uint8_t peaks[kPilots][kTraceBins] = {};

    void record(int slot, uint32_t elapsedMs, uint16_t rssi) {
        const auto bin = elapsedMs / stepMs;
        if (bin >= kTraceBins) return;
        used[slot] = std::max<unsigned>(used[slot], bin + 1);
        peaks[slot][bin] = std::max<unsigned>(peaks[slot][bin], std::clamp<unsigned>(rssi / 4, 1, 255));
    }
};

inline uint32_t lapOrigin(const Race& race, const PilotResult& lane) {
    if (!lane.hasPass || !race.config.firstPassStartsClock) return 0;
    uint32_t total = 0;
    for (unsigned i = 0; i < lane.count; ++i) total += lane.lapMs[i];
    const uint32_t last = (lane.lastPassUs - race.startUs + 500) / 1000;
    return last > total ? last - total : 0;
}

inline bool judgeLap(Race& race, int slot, bool insert, uint32_t value, uint32_t* firstGate) {
    if (!race.isRacer(slot)) return false;
    auto& lane = race.lanes[slot];
    const uint32_t origin = firstGate ? *firstGate : lapOrigin(race, lane);
    if (insert) {
        if (value > race.elapsedMs || lane.count >= kMaxLaps) return false;
        if ((firstGate || race.config.firstPassStartsClock) && !lane.hasPass) {
            lane.hasPass = true;
            lane.lastPassUs = race.startUs + value * 1000;
            if (firstGate) *firstGate = value;
            return true;
        }
        uint32_t previous = origin;
        unsigned index = 0;
        while (index < lane.count && value > previous + lane.lapMs[index]) previous += lane.lapMs[index++];
        if (value <= previous || (index < lane.count && value == previous + lane.lapMs[index])) return false;
        const uint32_t delta = value - previous;
        if (index < lane.count) {
            std::move_backward(lane.lapMs + index, lane.lapMs + lane.count, lane.lapMs + lane.count + 1);
            lane.lapMs[index + 1] -= delta;
        }
        lane.lapMs[index] = delta;
        ++lane.count;
    } else {
        if (value >= lane.count) return false;
        if (value + 1 < lane.count) lane.lapMs[value + 1] += lane.lapMs[value];
        std::move(lane.lapMs + value + 1, lane.lapMs + lane.count, lane.lapMs + value);
        lane.lapMs[--lane.count] = 0;
    }
    uint32_t end = origin;
    for (unsigned i = 0; i < lane.count; ++i) end += lane.lapMs[i];
    lane.hasPass = lane.count || firstGate || race.config.firstPassStartsClock;
    lane.lastPassUs = lane.hasPass ? race.startUs + end * 1000 : 0;
    return true;
}

struct HistoryRecord {
    Race race;
    char title[97] = {};
    char notes[257] = {};
    alignas(Race) RssiTrace trace;
    alignas(Race) uint32_t firstGateMs[kPilots] = {};
    bool separateHoleshot = false;
    alignas(Race) uint8_t formatMode = 0;

    alignas(Race) uint32_t lapRevision = 0;
    uint8_t excluded[kPilots][(kMaxLaps + 7) / 8] = {};

    alignas(Race) uint8_t hiddenHoleshots = 0;

    bool hasHoleshot(int slot) const {
        return separateHoleshot && !race.config.firstPassStartsClock && race.lanes[slot].hasPass &&
               !(hiddenHoleshots & (1u << slot));
    }

    bool lapExcluded(int slot, int lap) const {
        return excluded[slot][lap / 8] & (1u << (lap % 8));
    }

    // The original firmware stored just the Race prefix. New edits extend
    // that record, and tombstones keep the sequence after deleting a race.
    bool accept(size_t bytes) {
        if (bytes == sizeof(DeletedResult)) return race.format == kDeletedResultFormat;
        if (bytes == sizeof(Race)) {
            title[0] = notes[0] = '\0';
        } else if (bytes != offsetof(HistoryRecord, trace) && bytes != offsetof(HistoryRecord, firstGateMs) && bytes != offsetof(HistoryRecord, formatMode) && bytes != offsetof(HistoryRecord, lapRevision) && bytes != offsetof(HistoryRecord, hiddenHoleshots) && bytes != sizeof(HistoryRecord)) {
            return false;
        }
        if (bytes < offsetof(HistoryRecord, firstGateMs)) trace.stepMs = 0;
        if (bytes < offsetof(HistoryRecord, formatMode)) separateHoleshot = false;
        if (bytes < offsetof(HistoryRecord, lapRevision)) formatMode = 0;
        if (bytes < offsetof(HistoryRecord, hiddenHoleshots)) {
            lapRevision = 0;
            for (auto& mask : excluded) std::fill_n(mask, sizeof(mask), 0);
        }
        if (bytes != sizeof(HistoryRecord)) hiddenHoleshots = 0;
        return race.format == kResultFormat;
    }

    bool visible(uint32_t id) const {
        return race.format == kResultFormat && race.id == id;
    }
};

static_assert(offsetof(HistoryRecord, race) == 0);
static_assert(offsetof(Race, format) == offsetof(DeletedResult, format));
static_assert(offsetof(Race, id) == offsetof(DeletedResult, id));
