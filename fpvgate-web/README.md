# Веб-сайт FPVZasechka

В `dist/` размещены сайт, инструкция, сканер C5 и части образов для веб-прошивальщика. Cloudflare Worker обслуживает релизы и результаты тренировок через Durable Object. В `project-admin/` находится Worker панели управления.

## Проверка

Из каталога `fpvgate-web` запустите в PowerShell с Node.js 22 или новее:

```powershell
$env:FIRMWARE_RELEASE = (Resolve-Path ../firmware/release).Path
node check.mjs
```

Проверка сверяет манифесты с полными образами, проверяет страницу сканера и работу последовательной консоли с тестовым потоком.

## Развёртывание

Конфигурации Wrangler соответствуют действующим Worker. Для отдельного развёртывания задайте свои имена Worker и домены, включая привязку Durable Object админки. Из этого каталога разворачивайте публичный Worker до админки. Задайте секреты `RELEASE_ADMIN_PASSWORD` для публичного Worker и `ADMIN_PASSWORD` для панели через `wrangler secret put`. Значения секретов и данные рабочих Durable Object в репозиторий не входят.
