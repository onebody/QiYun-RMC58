def create_plugin():
    class SignalMonitor:
        CONFIG_KEYS = ()

        def feed(self, batch, config):
            return []

        def stats(self):
            return {}

    return SignalMonitor()
