// WebSocket client for StreamMaster (/ws/pad): receives live trigger events
// and requests the trigger dictionary ONLY on explicit syncDictionary() call.
export class StreamMasterClient extends EventTarget {
  constructor() {
    super();
    this.ws = null;
    this.url = '';
    this.status = 'disconnected';
    this._closed = true;
    this._retryMs = 2000;
    this._retryTimer = null;
    this._syncWaiters = [];
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.dispatchEvent(new CustomEvent('status', { detail: { status } }));
  }

  connect(url) {
    const nextUrl = String(url || '').trim();
    if (!nextUrl) {
      this.disconnect();
      return;
    }
    if (this.url === nextUrl && this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.disconnect();
    this.url = nextUrl;
    this._closed = false;
    this._retryMs = 2000;
    this._open();
  }

  disconnect() {
    this._closed = true;
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try { ws.close(); } catch {}
    }
    this._rejectWaiters(new Error('StreamMaster disconnected'));
    this._setStatus('disconnected');
  }

  _open() {
    if (this._closed || !this.url) return;
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    this._setStatus('connecting');
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this._setStatus('error');
      this._rejectWaiters(err);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this._retryMs = 2000;
      this._setStatus('connected');
      // Only send get_dictionary if there is an explicit pending sync request.
      if (this._syncWaiters.length) {
        try { ws.send(JSON.stringify({ type: 'get_dictionary' })); } catch {}
      }
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'dictionary' && Array.isArray(msg.triggers)) {
        const waiters = this._syncWaiters.splice(0);
        waiters.forEach((w) => { clearTimeout(w.timer); w.resolve(msg); });
        this.dispatchEvent(new CustomEvent('dictionary', { detail: msg }));
      } else if (msg.type === 'trigger' && msg.id) {
        this.dispatchEvent(new CustomEvent('trigger', { detail: msg }));
      }
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this._setStatus('error');
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this._setStatus('disconnected');
      this._rejectWaiters(new Error('Connection closed'));
      this._scheduleReconnect();
    };
  }

  _scheduleReconnect() {
    if (this._closed || !this.url) return;
    clearTimeout(this._retryTimer);
    const delay = this._retryMs;
    this._retryMs = Math.min(15000, Math.round(this._retryMs * 1.7));
    this._retryTimer = setTimeout(() => this._open(), delay);
  }

  _rejectWaiters(err) {
    const waiters = this._syncWaiters.splice(0);
    waiters.forEach((w) => { clearTimeout(w.timer); w.reject(err); });
  }

  syncDictionary(url, timeoutMs = 5000) {
    const targetUrl = String(url || this.url || '').trim();
    if (!targetUrl) return Promise.reject(new Error('StreamMaster URL is empty'));
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this._syncWaiters.indexOf(waiter);
          if (idx !== -1) this._syncWaiters.splice(idx, 1);
          reject(new Error('Timeout waiting for dictionary'));
        }, timeoutMs),
      };
      this._syncWaiters.push(waiter);
      if (this.url !== targetUrl || !this.ws || (this.ws.readyState !== WebSocket.OPEN && this.ws.readyState !== WebSocket.CONNECTING)) {
        this.connect(targetUrl);
      } else if (this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'get_dictionary' }));
        } catch (err) {
          const idx = this._syncWaiters.indexOf(waiter);
          if (idx !== -1) this._syncWaiters.splice(idx, 1);
          clearTimeout(waiter.timer);
          reject(err);
        }
      }
    });
  }
}
