#pragma once

#include <cmath>
#include <cstdint>
#include "driver/temperature_sensor.h"

class ChipTemperature {
public:
    void begin() {
        const temperature_sensor_config_t config = TEMPERATURE_SENSOR_CONFIG_DEFAULT(20, 100);
        if (temperature_sensor_install(&config, &sensor_) != ESP_OK) {
            sensor_ = nullptr;
        } else if (temperature_sensor_enable(sensor_) != ESP_OK) {
            temperature_sensor_uninstall(sensor_);
            sensor_ = nullptr;
        }
    }

    int sample(uint32_t nowUs) {
        if (sensor_ && (!sampled_ || nowUs - lastUs_ >= 2000000u)) {
            sampled_ = true;
            lastUs_ = nowUs;
            float celsius;
            value_ = temperature_sensor_get_celsius(sensor_, &celsius) == ESP_OK && std::isfinite(celsius)
                ? std::lround(celsius * 10) : INT16_MIN;
        }
        return value_;
    }

private:
    temperature_sensor_handle_t sensor_ = nullptr;
    uint32_t lastUs_ = 0;
    int value_ = INT16_MIN;
    bool sampled_ = false;
};
