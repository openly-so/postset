import { useEffect } from 'react';

export const realtimeEvent = 'postset:refresh';

export function useRealtime() {
  useEffect(() => {
    const url = new URL('/api/realtime', window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let socket: WebSocket;
    let timer: number;
    let renewal: number;
    let stopped = false;
    let backoff = 1000;
    function connect() {
      socket = new WebSocket(url);
      socket.onopen = () => {
        backoff = 1000;
        renewal = window.setTimeout(() => socket.close(), 4 * 60_000);
      };
      socket.onmessage = event => {
        if (event.data === 'refresh') window.dispatchEvent(new Event(realtimeEvent));
      };
      socket.onclose = () => {
        window.clearTimeout(renewal);
        if (stopped) return;
        timer = window.setTimeout(connect, backoff);
        backoff = Math.min(30000, backoff * 2);
      };
    }
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearTimeout(renewal);
      socket.close();
    };
  }, []);
}
