class DeviceHeartbeatLogger:
    subscribes = ("device.registered","device.online","device.removed")
    def __init__(self): self._counts = {e:0 for e in self.subscribes}
    def handle(self, ctx, event_type, data): self._counts[event_type] = self._counts.get(event_type,0)+1
def create_plugin(): return DeviceHeartbeatLogger()
