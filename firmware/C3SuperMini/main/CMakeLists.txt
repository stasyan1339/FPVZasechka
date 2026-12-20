set(C5HOST "../../C5MK/host/c5host")
idf_component_register(SRCS "main.cpp" "${C5HOST}/c5host.cpp"
    INCLUDE_DIRS "${C5HOST}"
    PRIV_REQUIRES esp_app_format esp_driver_uart esp_driver_tsens esp_event esp_http_server esp_netif esp_timer esp_wifi nvs_flash json
    EMBED_TXTFILES "panel.html")
