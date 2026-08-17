// Web Serial shim for browsers without navigator.serial (e.g. Firefox).
// Backed by the local serial bridge: scripts/glove-ws-bridge.py (ws://127.0.0.1:8765).
// PID 22329 (0x5739) = LeftGlove, 22336 (0x5740) = RightGlove — the app reads
// getInfo() to decide which hand to render; the bridge streams the real device,
// so report the PID of the currently connected glove here.
(function () {
  // Firefox (snap) has navigator.serial but its sandbox hides /dev/ttyACM*,
  // so force the bridge there as well; only genuine Chrome/Edge keep native Web Serial.
  var isFirefox = /Firefox/i.test(navigator.userAgent);
  if (navigator.serial && !isFirefox) return;

  var BRIDGE_URL = "ws://127.0.0.1:8765";
  var REPORTED_INFO = { usbVendorId: 0x0483, usbProductId: 22329 }; // left glove

  function BridgePort() {
    this.readable = null;
    this.writable = null;
    this._ws = null;
  }

  BridgePort.prototype.getInfo = function () {
    return REPORTED_INFO;
  };

  BridgePort.prototype.open = function (_options) {
    var self = this;
    var ws = new WebSocket(BRIDGE_URL);
    ws.binaryType = "arraybuffer";
    self._ws = ws;
    return new Promise(function (resolve, reject) {
      ws.onopen = function () {
        self.readable = new ReadableStream({
          start: function (controller) {
            ws.onmessage = function (event) {
              if (typeof event.data === "string") {
                try {
                  var info = JSON.parse(event.data);
                  if (info.error) controller.error(new Error(info.error));
                } catch (_) {}
                return;
              }
              controller.enqueue(new Uint8Array(event.data));
            };
            ws.onclose = function () {
              try { controller.close(); } catch (_) {}
            };
          },
          cancel: function () {
            ws.close();
          },
        });
        self.writable = new WritableStream({
          write: function (chunk) {
            if (ws.readyState === 1) ws.send(chunk);
          },
        });
        resolve();
      };
      ws.onerror = function () {
        reject(new Error("无法连接本地串口桥 " + BRIDGE_URL + "，请先运行 glove-ws-bridge.py"));
      };
    });
  };

  BridgePort.prototype.setSignals = function () {
    return Promise.resolve();
  };

  BridgePort.prototype.close = function () {
    if (this._ws) this._ws.close();
    this.readable = null;
    this.writable = null;
    return Promise.resolve();
  };

  // Plain assignment is silently ignored when a native readonly
  // navigator.serial getter exists (Firefox), so define an own property.
  Object.defineProperty(navigator, "serial", {
    configurable: true,
    value: {
      isBridgeShim: true,
      requestPort: function () {
        return Promise.resolve(new BridgePort());
      },
      getPorts: function () {
        return Promise.resolve([]);
      },
      addEventListener: function () {},
      removeEventListener: function () {},
    },
  });
})();
