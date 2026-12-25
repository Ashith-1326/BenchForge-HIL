"""Hardware adapters: virtual twin and real serial/HTTP/MQTT-bridge."""

from agent.adapters.base import AdapterError, HardwareAdapter
from agent.adapters.serial_http import SerialHttpAdapter
from agent.adapters.virtual import VirtualTwinAdapter

__all__ = ["AdapterError", "HardwareAdapter", "SerialHttpAdapter", "VirtualTwinAdapter"]
