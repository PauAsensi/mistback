// Mistback en el navegador: conexion directa entre jugadores (WebRTC).
// Para presentarse usan varios tablones publicos a la vez (dos MQTT y dos de WebTorrent, que van por el puerto 443, el de las webs). Lo que se deja alli va cifrado con el codigo de la partida,
// asi que el tablon no ve ni las direcciones ni el contenido. Una vez enlazados, los datos van de navegador a navegador.
(function () {
  'use strict';
  const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', te = new TextEncoder(), td = new TextDecoder();
  const TABLONES = window.MISTRED_TABLONES || ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://tracker.openwebtorrent.com', 'wss://tracker.webtorrent.dev'];
  const ICE = window.MISTRED_ICE || [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478', 'stun:stun.nextcloud.com:443'] }];
  const TROZO = 15000, azar = n => crypto.getRandomValues(new Uint8Array(n)), hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  const limpia = c => { c = (c || '').toUpperCase(); const m = /SALA=([A-Z0-9-]+)/.exec(c); return (m ? m[1] : c).replace(/[^A-Z0-9]/g, ''); };

  // ---------- relojes que no se duermen ----------
  // Si el anfitrion cambia de pestaña (para mandar el enlace, por ejemplo) el navegador frena los relojes normales a uno por minuto
  // y se perdia el tablon. Este late dentro de un Worker, que no se frena.
  const reloj = (() => {
    const l = new Set(), late = () => { const t = performance.now(); for (const x of [...l]) if (l.has(x) && t >= x.t) { if (x.cada) x.t = t + x.cada; else l.delete(x); try { x.f(); } catch (e) { console.warn('[red]', e && e.message); } } };
    let mio = 0; const suplente = () => { if (!mio) mio = setInterval(late, 200); }; try { const w = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),200)'], { type: 'text/javascript' }))); w.onmessage = late; w.onerror = suplente; } catch (e) { suplente(); }
    const pon = (ms, f, cada) => { const x = { t: performance.now() + ms, f, cada }; l.add(x); return x; }; return { tras: (ms, f) => pon(ms, f, 0), cada: (ms, f) => pon(ms, f, ms), quita: x => l.delete(x) };
  })();

  // ---------- tablon: lo minimo de MQTT 3.1.1 ----------
  function tablon(url, raiz, yo, alLlegar, alCambiar) {
    const tema = raiz + '/' + yo; let ws, vivo = true, listo = false, ping, espera = 1000;
    const cad = s => { const b = te.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
    const paquete = (tipo, cuerpo) => { let n = cuerpo.length; const l = []; do { let d = n % 128; n = n / 128 | 0; if (n) d |= 128; l.push(d); } while (n); const r = new Uint8Array(1 + l.length + cuerpo.length); r[0] = tipo; r.set(l, 1); r.set(cuerpo, 1 + l.length); return r; };
    function abre() {
      if (!vivo) return; try { ws = new WebSocket(url, 'mqtt'); } catch (e) { return otra(); } ws.binaryType = 'arraybuffer'; let cola = new Uint8Array(0);
      ws.onopen = () => ws.send(paquete(0x10, [...cad('MQTT'), 4, 2, 0, 40, ...cad('mb' + hex(azar(9)))]));
      ws.onmessage = e => {
        const n = new Uint8Array(e.data), j = new Uint8Array(cola.length + n.length); j.set(cola); j.set(n, cola.length); cola = j;
        for (;;) {
          if (cola.length < 2) return; let l = 0, m = 1, i = 1, d; do { if (i >= cola.length) return; d = cola[i++]; l += (d & 127) * m; m *= 128; } while (d & 128); if (l > 200000) { ws.close(); return; } if (cola.length < i + l) return; const c = cola.slice(i, i + l), t = cola[0] >> 4; cola = cola.slice(i + l);
          if (t === 2) { if (c[1] !== 0) { ws.close(); return; } ws.send(paquete(0x82, [0, 1, ...cad(tema), 0])); reloj.quita(ping); ping = reloj.cada(20000, () => { try { ws.send(new Uint8Array([0xC0, 0])); } catch (e) { } }); }
          else if (t === 9) { listo = true; espera = 1000; alCambiar(); } else if (t === 3) { const k = c[0] << 8 | c[1]; alLlegar(c.slice(2 + k)); }
        }
      };
      ws.onclose = () => { reloj.quita(ping); if (listo) { listo = false; alCambiar(); } otra(); }; ws.onerror = () => { };
    }
    let vez; function otra() { if (vivo) { reloj.quita(vez); vez = reloj.tras(espera, abre); espera = Math.min(espera * 2, 15000); } }
    abre(); return { get listo() { return listo; }, ya() { if (vivo && !listo && vez) { vez.t = 0; espera = 1000; } }, publica(para, b) { if (!listo) return; const h = cad(raiz + '/' + para), r = new Uint8Array(h.length + b.length); r.set(h); r.set(b, h.length); try { ws.send(paquete(0x30, r)); } catch (e) { } }, cierra() { vivo = false; reloj.quita(ping); reloj.quita(vez); try { ws.close(); } catch (e) { } } };
  }
  // El otro tipo de tablon: un «tracker» de WebTorrent. Reparte lo que le das entre los demas que miran la misma sala, asi que cada mensaje dice para quien es.
  const a64 = b => { let t = ''; for (const x of b) t += String.fromCharCode(x); return btoa(t); }, de64 = t => Uint8Array.from(atob(t), c => c.charCodeAt(0));
  function rastreador(url, raiz, yo, alLlegar, alCambiar) {
    const sala = raiz.replace(/^.*\//, '').slice(0, 20), quien = hex(azar(10)); let ws, vivo = true, listo = false, espera = 1000, vez, sigue;
    const di = o => { try { ws.send(JSON.stringify({ action: 'announce', info_hash: sala, peer_id: quien, uploaded: 0, downloaded: 0, left: 1, numwant: 0, ...o })); } catch (e) { } };
    const otra = () => { if (vivo) { reloj.quita(vez); vez = reloj.tras(espera, abre); espera = Math.min(espera * 2, 15000); } };
    function abre() {
      if (!vivo) return; try { ws = new WebSocket(url); } catch (e) { return otra(); } ws.onopen = () => di({ event: 'started', offers: [] }); ws.onerror = () => { };
      ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } if (!m || m.info_hash && m.info_hash !== sala) return; if (m.offer && typeof m.offer.sdp === 'string' && m.offer.sdp.length < 90000) { let b; try { b = de64(m.offer.sdp); } catch (x) { return; } alLlegar(b); } else if (!listo && !m['failure reason']) { listo = true; espera = 1000; reloj.quita(sigue); sigue = reloj.cada(50000, () => di({ offers: [] })); alCambiar(); } };
      ws.onclose = () => { reloj.quita(sigue); if (listo) { listo = false; alCambiar(); } otra(); };
    }
    abre(); return { get listo() { return listo; }, ya() { if (vivo && !listo && vez) { vez.t = 0; espera = 1000; } }, publica(para, b) { if (!listo) return; const sdp = a64(b); di({ numwant: 4, offers: [0, 0, 0, 0].map(() => ({ offer_id: hex(azar(10)), offer: { type: 'offer', sdp } })) }); }, cierra() { vivo = false; reloj.quita(sigue); reloj.quita(vez); try { ws.close(); } catch (e) { } } };
  }

  // ---------- sala ----------
  let S = null; const eventos = [];
  async function claves(cod) { const k = await crypto.subtle.importKey('raw', te.encode(cod), 'PBKDF2', false, ['deriveBits']); const b = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode('mistback-sala-1'), iterations: 150000 }, k, 384)); return { tema: 'mistback/' + hex(b.slice(0, 16)), llave: await crypto.subtle.importKey('raw', b.slice(16, 48), 'AES-GCM', false, ['encrypt', 'decrypt']) }; }
  function nueva(anfitrion, cod) {
    cierra(); const s = S = { anfitrion, cod, estado: 0, error: '', pares: new Map(), porId: new Map(), sig: 1, tabl: [], vistos: new Set(), t0: performance.now(), yo: anfitrion ? 'h' : hex(azar(6)), v: 1, tics: 0, cierres: [] };
    claves(cod).then(k => { if (S !== s) return; s.k = k; s.tabl = TABLONES.map(u => (/tracker|rastro/.test(u) ? rastreador : tablon)(u, k.tema, s.yo, b => llega(s, b), () => cambia(s))); }).catch(() => { s.estado = -1; s.error = 'cifrado'; });
    s.reloj = reloj.cada(1000, () => tic(s)); if (anfitrion && navigator.locks) navigator.locks.request('mistback-sala', { mode: 'shared' }, () => new Promise(r => s.cierres.push(r))).catch(() => { }); /* asi el navegador no congela la pestaña de quien tiene la partida */ return s;
  }
  function cambia(s) { if (S !== s) return; const hay = s.tabl.some(t => t.listo); if (s.anfitrion) { if (hay && s.estado <= 0) s.estado = 1; else if (!hay && s.estado === 1) s.estado = 0; } else if (hay && s.estado === 0) llama(s); }
  async function deja(s, para, o) { if (!s.k) return; o = { ...o, i: hex(azar(6)), a: para }; const iv = azar(12), c = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, s.k.llave, te.encode(JSON.stringify(o)))), b = new Uint8Array(12 + c.length); b.set(iv); b.set(c, 12); for (const t of s.tabl) t.publica(para, b); }
  async function llega(s, b) {
    if (S !== s || b.length < 29 || b.length > 60000) return; let o; try { o = JSON.parse(td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, s.k.llave, b.slice(12)))); } catch (e) { return; }
    if (S !== s || o.a && o.a !== s.yo || s.vistos.has(o.i)) return; s.vistos.add(o.i); if (s.vistos.size > 500) s.vistos.delete(s.vistos.values().next().value);
    try { if (s.anfitrion) await alAnfitrion(s, o); else await alInvitado(s, o); } catch (e) { console.warn('[red]', e && e.message); }
  }
  const INTENTOS = 5, PLAZO = 18000; const llama = s => { if (s.estado < 2) deja(s, 'h', { k: 'hola', g: s.yo, v: s.v, n: s.p && s.p.n }); };
  // Cada equipo va descubriendo por que direcciones se le alcanza, y algunas tardan. Se manda la propuesta enseguida y las direcciones segun aparecen;
  // antes se cortaba a los dos segundos y, si la buena llegaba tarde, no habia forma de enlazar.
  function junta(s, p, para, g) { p.mias = []; p.pc.onicecandidate = e => { if (!e.candidate || !e.candidate.candidate) return; p.mias.push(e.candidate.toJSON()); if (!p.aviso) p.aviso = reloj.tras(150, () => { p.aviso = null; dirs(s, p, para, g); }); }; }
  function dirs(s, p, para, g) { if (S === s && !p.muerto && !p.abierto && p.n && p.mias.length) deja(s, para, { k: 'dir', g, n: p.n, c: p.mias }); }
  async function apunta(p, c) { if (!p.pc.remoteDescription) { p.suyas = c; return; } p.puestas = p.puestas || new Set(); for (const x of c || []) { if (!x || typeof x.candidate !== 'string' || p.puestas.has(x.candidate) || p.puestas.size > 60) continue; p.puestas.add(x.candidate); try { await p.pc.addIceCandidate(x); } catch (e) { } } }

  function par(s, g) {
    const pc = new RTCPeerConnection({ iceServers: ICE }), p = { g, pc, id: 0, abierto: false, partes: [], tam: 0, rtt: 60, visto: performance.now(), t0: performance.now() };
    p.r = pc.createDataChannel('r', { negotiated: true, id: 0, ordered: true }); p.u = pc.createDataChannel('u', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
    const abre = () => { if (p.abierto || p.muerto || p.r.readyState !== 'open' || p.u.readyState !== 'open') return; p.abierto = true; p.visto = performance.now(); if (s.anfitrion) { p.id = s.sig++; s.porId.set(p.id, p); eventos.push({ t: 1, id: p.id }); } else { s.estado = 2; for (const t of s.tabl) t.cierra(); s.tabl = []; } };
    for (const c of [p.r, p.u]) { c.binaryType = 'arraybuffer'; c.onopen = abre; c.onmessage = e => recibe(s, p, new Uint8Array(e.data)); c.onclose = () => pierde(s, p); }
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') pierde(s, p); }; return p;
  }
  function recibe(s, p, b) {
    if (S !== s || p.muerto || !b.length) return; p.visto = performance.now();
    switch (b[0]) {
      case 0: eventos.push({ t: 2, id: p.id, d: b.subarray(1) }); break;
      case 1: case 2: { p.tam += b.length - 1; if (p.tam > 8e6) { p.partes = []; p.tam = 0; return; } p.partes.push(b.subarray(1)); if (b[0] === 2) { const d = new Uint8Array(p.tam); let o = 0; for (const x of p.partes) { d.set(x, o); o += x.length; } p.partes = []; p.tam = 0; eventos.push({ t: 2, id: p.id, d }); } break; }
      case 3: { const r = b.slice(); r[0] = 4; manda(p.u, r); break; }
      case 4: { const t = new DataView(b.buffer, b.byteOffset).getFloat64(1); p.rtt = p.rtt * .7 + (performance.now() - t) * .3; break; }
      case 5: pierde(s, p); break;
    }
  }
  function manda(c, b) { if (c.readyState !== 'open') return false; try { c.send(b); return true; } catch (e) { return false; } }
  function pierde(s, p) { if (p.muerto) return; p.muerto = true; setTimeout(() => { try { p.pc.close(); } catch (e) { } }, 100); if (s.pares.get(p.g) === p) s.pares.delete(p.g); if (s.porId.get(p.id) === p) s.porId.delete(p.id); if (S !== s) return; if (p.abierto) { eventos.push({ t: 3, id: p.id }); if (!s.anfitrion) { s.estado = 3; s.error = 'corte'; } } else if (!s.anfitrion) { s.p = null; if (s.v >= INTENTOS) { s.estado = 3; s.error = 'red'; } else { s.v++; s.estado = 0; llama(s); } } }

  async function alAnfitrion(s, o) {
    if (typeof o.g !== 'string' || !/^[0-9a-f]{12}$/.test(o.g)) return; let p = s.pares.get(o.g);
    if (o.k === 'hola') {
      const v = o.v | 0; if (p && v > p.v) { pierde(s, p); p = null; } // el invitado empieza de nuevo: hace falta una propuesta nueva, la vieja ya no vale
      if (p) { if (p.oferta && !p.abierto && o.n !== p.n) deja(s, o.g, p.oferta); return; }
      if (s.pares.size >= 8) { const viejo = [...s.pares.values()].find(q => !q.abierto && performance.now() - q.t0 > 8000); if (!viejo) return; pierde(s, viejo); }
      p = par(s, o.g); p.v = v; s.pares.set(o.g, p); junta(s, p, o.g, o.g); const n = hex(azar(4)), of = await p.pc.createOffer(); p.oferta = { k: 'oferta', n, v, s: of.sdp }; p.n = n; await p.pc.setLocalDescription(of); if (!p.muerto) deja(s, o.g, p.oferta);
    }
    else if (!p || p.n !== o.n) return;
    else if (o.k === 'dir') await apunta(p, o.c);
    else if (o.k === 'resp' && !p.contesta && p.pc.signalingState === 'have-local-offer') { p.contesta = true; try { await p.pc.setRemoteDescription({ type: 'answer', sdp: o.s }); } catch (e) { p.contesta = false; throw e; } if (p.suyas) await apunta(p, p.suyas); }
  }
  async function alInvitado(s, o) {
    if (s.estado >= 2) return; if (o.k === 'dir') { if (s.p && s.p.n === o.n) await apunta(s.p, o.c); else s.antes = o; return; }
    if (o.k !== 'oferta' || o.v && o.v !== s.v) return; if (s.p) { if (s.p.n === o.n && s.p.resp) deja(s, 'h', s.p.resp); return; }
    const p = s.p = par(s, 'h'); p.n = o.n; s.estado = 1; junta(s, p, 'h', s.yo); await p.pc.setRemoteDescription({ type: 'offer', sdp: o.s }); if (s.antes && s.antes.n === o.n) await apunta(p, s.antes.c); if (p.suyas) await apunta(p, p.suyas); const re = await p.pc.createAnswer(); p.resp = { k: 'resp', g: s.yo, n: o.n, s: re.sdp }; await p.pc.setLocalDescription(re); if (!p.muerto) deja(s, 'h', p.resp);
  }
  function tic(s) {
    if (S !== s) return; const t = performance.now(); s.tics++; if (!s.anfitrion && s.estado < 2) { if (!s.p || s.tics % 2 === 0) llama(s); if (s.p && s.tics % 2 === 1) { if (s.p.resp) deja(s, 'h', s.p.resp); dirs(s, s.p, 'h', s.yo); } if (s.p && t - s.p.t0 > PLAZO) pierde(s, s.p); }
    const l = s.anfitrion ? [...s.pares.values()] : s.p ? [s.p] : []; for (const p of l) if (p.abierto) { const b = new Uint8Array(9); b[0] = 3; new DataView(b.buffer).setFloat64(1, t); manda(p.u, b); if (t - p.visto > 20000) pierde(s, p); } else if (s.anfitrion) { if (t - p.t0 > 40000) pierde(s, p); else if (s.tics % 2 === 0) dirs(s, p, p.g, p.g); }
  }
  function cierra() { const s = S; if (!s) return; S = null; reloj.quita(s.reloj); for (const f of s.cierres) f(); eventos.length = 0; const l = s.anfitrion ? [...s.pares.values()] : s.p ? [s.p] : []; for (const p of l) { manda(p.r, new Uint8Array([5])); p.muerto = true; setTimeout(() => { try { p.pc.close(); } catch (e) { } }, 300); } for (const t of s.tabl) t.cierra(); }

  window.MistRed = {
    limpia, vale: c => limpia(c).length === 8,
    crea(c) { c = limpia(c); if (c.length !== 8) { c = ''; for (const x of azar(8)) c += ABC[x % ABC.length]; } nueva(true, c); return c; }, // con el codigo de la ultima vez, los enlaces ya enviados siguen valiendo
    une(c) { c = limpia(c); if (c.length !== 8) return false; nueva(false, c); return true; },
    estado: () => S ? S.estado : -2, error: () => S ? S.error : '', codigo: () => S ? S.cod : '', intento: () => S ? S.v : 0, segundos: () => S ? (performance.now() - S.t0) / 1000 : 0, tablones: () => S ? S.tabl.filter(t => t.listo).length : 0,
    envia(id, fiable, d) { const s = S; if (!s) return false; const p = s.anfitrion ? s.porId.get(id) : s.p; if (!p || !p.abierto) return false; if (!fiable) { if (p.u.bufferedAmount > 200000) return true; const b = new Uint8Array(d.length + 1); b.set(d, 1); return manda(p.u, b); } if (d.length <= TROZO) { const b = new Uint8Array(d.length + 1); b.set(d, 1); return manda(p.r, b); } for (let i = 0; i < d.length; i += TROZO) { const x = d.subarray(i, i + TROZO), b = new Uint8Array(x.length + 1); b[0] = i + TROZO >= d.length ? 2 : 1; b.set(x, 1); if (!manda(p.r, b)) return false; } return true; },
    echa(id) { const s = S; if (!s) return; const p = s.anfitrion ? s.porId.get(id) : s.p; if (!p) return; manda(p.r, new Uint8Array([5])); p.muerto = true; s.pares.delete(p.g); s.porId.delete(p.id); setTimeout(() => { try { p.pc.close(); } catch (e) { } }, 400); },
    rtt(id) { const s = S; if (!s) return 0; const p = s.anfitrion ? s.porId.get(id) : s.p; return p ? Math.round(p.rtt) : 0; }, mira: () => eventos[0], saca: () => eventos.shift(), cierra,
  };
  addEventListener('pagehide', cierra); const despierta = () => { if (S) for (const t of S.tabl) t.ya(); }; addEventListener('online', despierta); document.addEventListener('visibilitychange', () => { if (!document.hidden) despierta(); });
})();
