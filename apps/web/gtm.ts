// Postset intentionally sends no Content-Security-Policy, so tags added in GTM can run unchanged.
declare global {
  interface Window {
    dataLayer?: unknown[];
  }
}

export function loadGtm(id: string) {
  if (document.querySelector('script[data-postset-gtm]')) return;
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' });
  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://www.googletagmanager.com/gtm.js?id=' + encodeURIComponent(id);
  script.setAttribute('data-postset-gtm', '');
  document.head.appendChild(script);
}
