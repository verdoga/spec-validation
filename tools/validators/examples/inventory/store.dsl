workspace "Inventory" {
    model {
        kiosk = softwareSystem "Kiosk"
        store = softwareSystem "Store"
        kiosk -> store "Orders" "HTTPS"
    }
}
