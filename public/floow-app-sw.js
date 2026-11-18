// FLOOW APP · service worker dos avisos (Web Push): pedido novo e agenda do projeto.
// Fica separado do service worker do FLOOW Gestão: vale só para /loja.html.
// O aviso chega SEM conteúdo; aqui ele pergunta à plataforma o que mostrar
// (push_info) e mostra a notificação no celular/computador.
const API = 'https://uqyyjokexnyrvlpaktup.supabase.co/functions/v1/loja-api';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let d = { titulo: '🔔 FLOOW APP', corpo: 'Toque para ver.', tag: 'pedido' };
    try {
      const sub = await self.registration.pushManager.getSubscription();
      const r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ acao: 'push_info', endpoint: sub ? sub.endpoint : '' }) });
      const j = await r.json();
      if (j && j.titulo) d = j;
    } catch (x) { /* sem internet: mostra o aviso padrão */ }
    const projeto = String(d.tag || '').startsWith('projeto');
    // app aberto na tela? avisa para atualizar a lista
    const abertos = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    abertos.forEach((c) => c.postMessage({ tipo: projeto ? 'projeto-novo' : 'pedido-novo' }));
    await self.registration.showNotification(d.titulo, {
      body: d.corpo, tag: d.tag || 'pedido', renotify: true, requireInteraction: !projeto && d.tag !== 'teste',
      icon: '/floow-app-192.png', vibrate: [200, 100, 200, 100, 300],
      data: { url: d.url || '/loja.html#pedidos' },
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/loja.html';
  const hash = url.includes('#') ? url.split('#')[1] : 'pedidos';
  e.waitUntil((async () => {
    const ws = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of ws) {
      if (w.url.includes('/loja.html')) { await w.focus(); w.postMessage({ tipo: 'abrir', tela: hash }); return; }
    }
    await self.clients.openWindow(url);
  })());
});
