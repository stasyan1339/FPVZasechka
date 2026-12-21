# FPVZasechka

**Сайт:** [zasechka.fpvs.workers.dev](https://zasechka.fpvs.workers.dev/)

Автономная засечка для FPV-гонок и тренировок. ESP32-C5 SuperMini измеряет RSSI видеопередатчиков, а ESP32-C3 SuperMini ведёт хронометраж, хранит результаты и раздаёт веб-панель по Wi-Fi.

- До восьми пилотов, калибровка RSSI и минимальное время круга.
- Четыре формата гонки, звуковой отсчёт и судейская правка кругов и холшота.
- История до 48 результатов при актуальной таблице разделов C3, экспорт CSV и публикация результатов тренировок.
- Интеграция с [PhoneVisual](https://github.com/stasyan1339/PhoneVisual) для таймера и результатов поверх видео.

## Как выглядит засечка

| Готовое устройство | Засечка во время полёта |
| --- | --- |
| [![Засечка C3 и C5 в собранном корпусе](fpvgate-web/dist/assets/enclosure/assembled-1.webp)](fpvgate-web/dist/assets/enclosure/assembled-1.webp) | [![Кадр из демонстрации засечки с таймером и результатами](fpvgate-web/dist/assets/demo/race-1214.png)](https://zasechka.fpvs.workers.dev/guide#race-video) |

Фото устройства обработано с помощью ИИ. По правому изображению открывается видео работы засечки.

## Подключение

| ESP32-C3 SuperMini | ESP32-C5 SuperMini |
| --- | --- |
| GPIO4, TX | GPIO4, RX |
| GPIO5, RX | GPIO5, TX |
| GND | GND |

Прошить обе платы можно через [веб-прошивальщик](https://zasechka.fpvs.workers.dev/tools#install). Затем подключитесь к сети FPVZasechka-C3 и откройте http://192.168.4.1/. [Руководство](https://zasechka.fpvs.workers.dev/guide) описывает питание, сборку, калибровку и работу с PhoneVisual.

## Состав проекта

| Каталог | Содержимое |
| --- | --- |
| [firmware/C3SuperMini](firmware/C3SuperMini) | Прошивка засечки и локальная веб-панель |
| [firmware/C5MK/multipilot](firmware/C5MK/multipilot) | Прошивка RSSI-приёмника, сканер, тесты и инструменты |
| [firmware/release](firmware/release) | Полные образы ESP32-C3 и ESP32-C5 SuperMini |
| [fpvgate-web](fpvgate-web) | Сайт, веб-прошивальщик и Cloudflare Workers |
| [hardware/enclosure](hardware/enclosure) | Модели корпуса и материалы для печати |
| [licenses](licenses) | Лицензии компонентов и указание авторства |

## Корпус

[Комплектные STL для корпуса под M3×19](fpvgate-web/dist/assets/enclosure) совпадают с файлами на сайте. [Материалы прототипа корпуса](hardware/enclosure/README.md) описывают отдельную конструкцию.

## Лицензии

Условия зависят от компонента. См. [лицензии и авторство](licenses/README.md).
