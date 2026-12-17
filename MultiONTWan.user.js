// ==UserScript==
// @name        Multi-Locate ONT - WAN Info
// @namespace   Violentmonkey Scripts
// @match       *://190.153.58.82/fttx/locate-ont*
// @grant       none
// @version     5.3
// @author      Ing. Adrian Leon
// @updateURL    https://raw.githubusercontent.com/TakRiuto/ACSScripts/release/MultiONTWan.user.js
// @downloadURL  https://raw.githubusercontent.com/TakRiuto/ACSScripts/release/MultiONTWan.user.js
// @icon         https://avatars.githubusercontent.com/u/20828447?v=4
// ==/UserScript==

(function () {
    'use strict';

    const CONCURRENCY = 10;
    const MAX_RETRIES = 5;
    const FETCH_TIMEOUT_MS = 20000;
    const RETRY_DELAY_MS = 2000;
    const TASK_COOLDOWN_MS = 150;

    class AuthExpiredError extends Error {
        constructor() {
            super('Sesión expirada');
            this.name = 'AuthExpiredError';
        }
    }

    function getAuthToken() {
        try {
            const rawUser = localStorage.getItem('currentUser');
            if (rawUser) {
                const tokenId = JSON.parse(rawUser)?.token?.id;
                if (typeof tokenId === 'string' && tokenId.length > 0) return tokenId;
            }
        } catch {}

        const regexJWT = /(eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)/;
        for (const storage of [localStorage, sessionStorage]) {
            for (let i = 0; i < storage.length; i++) {
                const val = storage.getItem(storage.key(i));
                if (typeof val === 'string' && val.includes('eyJ')) {
                    const match = val.match(regexJWT);
                    if (match) return match[1];
                }
            }
        }
        return null;
    }

    function escapeCsvCell(value) {
        if (value === null || value === undefined) return '""';
        const str = String(value).replace(/"/g, '""').replace(/[\r\n]+/g, ' ').trim();
        return `"${str}"`;
    }

    // Parsea la respuesta en texto plano de la OLT Huawei (Modo WAN)
    function parseWanInfo(rawText) {
        const services = {
            internet: 'N/A',
            tr069: 'N/A',
            voip: 'N/A'
        };

        if (typeof rawText !== 'string' || !rawText.trim()) return services;

        const bloques = rawText.split(/-{20,}/);
        const setIfBetter = (key, ip) => {
            if (services[key] === 'N/A' || services[key] === 'Sin IP' || (ip !== 'Sin IP' && ip !== 'N/A')) {
                services[key] = ip;
            }
        };

        for (const bloque of bloques) {
            const serviceMatch = bloque.match(/Service type\s*:\s*([^\r\n]+)/i);
            const ipMatch = bloque.match(/IP(?:v4)?\s*address\s*:\s*([^\r\n]+)/i);

            if (serviceMatch) {
                const tipo = serviceMatch[1].trim().toLowerCase();
                let ip = ipMatch ? ipMatch[1].trim() : 'Sin IP';

                if (ip === '-' || ip === '' || ip === '0.0.0.0') {
                    ip = 'Sin IP';
                }

                if (tipo.includes('internet')) setIfBetter('internet', ip);
                else if (tipo.includes('tr069')) setIfBetter('tr069', ip);
                else if (tipo.includes('voip')) setIfBetter('voip', ip);
            }
        }

        return services;
    }

    // Extrae el último registro diario de consumo en GB (1 GB = 1e9 bytes)
    function parseLastConsumption(records) {
        if (!Array.isArray(records) || records.length === 0) {
            return {
                fecha: 'Sin registros',
                upGb: 'N/A',
                downGb: 'N/A',
                totalGb: 'N/A'
            };
        }

        let ultimo = records[0];
        for (const item of records) {
            const dayItem = item?.consumptionDay || '';
            const dayUltimo = ultimo?.consumptionDay || '';
            if (dayItem > dayUltimo) {
                ultimo = item;
            } else if (dayItem === dayUltimo && (item?.createdAt || '') > (ultimo?.createdAt || '')) {
                ultimo = item;
            }
        }

        const upBytes = Number(ultimo?.up);
        const downBytes = Number(ultimo?.down);
        const upValido = Number.isFinite(upBytes) ? upBytes : 0;
        const downValido = Number.isFinite(downBytes) ? downBytes : 0;

        return {
            fecha: ultimo?.consumptionDay || 'N/A',
            upGb: (upValido / 1e9).toFixed(2),
            downGb: (downValido / 1e9).toFixed(2),
            totalGb: ((upValido + downValido) / 1e9).toFixed(2)
        };
    }

    async function fetchWithTimeout(url, headers, timeoutMs, externalSignal) {
        const controller = new AbortController();
        const onExternalAbort = () => controller.abort(externalSignal?.reason);

        if (externalSignal) {
            if (externalSignal.aborted) {
                controller.abort(externalSignal.reason);
            } else {
                externalSignal.addEventListener('abort', onExternalAbort, { once: true });
            }
        }

        const timer = setTimeout(() => {
            controller.abort(new DOMException('Timeout', 'TimeoutError'));
        }, timeoutMs);

        try {
            return await fetch(url, { headers, signal: controller.signal });
        } finally {
            clearTimeout(timer);
            if (externalSignal) {
                externalSignal.removeEventListener('abort', onExternalAbort);
            }
        }
    }

    function sleepAbortable(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new DOMException('Aborted', 'AbortError'));
                return;
            }
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            const onAbort = () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
            };
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    // Ejecuta fetch con timeout y reintentos automáticos en fallos de red/timeout/429/5xx
    async function fetchWithRetry(url, headers, timeoutMs, signal, onRetry) {
        for (let intento = 1; intento <= MAX_RETRIES; intento++) {
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

            try {
                const res = await fetchWithTimeout(url, headers, timeoutMs, signal);

                if (res.status === 401 || res.status === 403) {
                    throw new AuthExpiredError();
                }

                // 2xx o 4xx de negocio (400, 404, etc., excepto 408/429) no requieren reintento
                if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
                    return res;
                }

                if (intento === MAX_RETRIES) return res;
            } catch (err) {
                if (err instanceof AuthExpiredError || signal.aborted) throw err;
                if (intento === MAX_RETRIES) throw err;
            }

            if (onRetry) onRetry(intento + 1, MAX_RETRIES);
            await sleepAbortable(RETRY_DELAY_MS, signal);
        }
    }

    let intentosInyeccion = 0;

    function inyectarPanel() {
        if (document.getElementById('vm-wan-filter')) return;
        const mainRow = document.querySelector('input[formcontrolname="serialNumber"]')?.closest('.row');
        if (!mainRow) {
            if (intentosInyeccion++ < 30 && window.location.pathname.includes('/fttx/locate-ont')) {
                setTimeout(inyectarPanel, 1000);
            }
            return;
        }

        const panel = document.createElement('div');
        panel.id = 'vm-wan-filter';
        panel.style.cssText = 'background:#f4f4f4; border:2px solid #1ab394; padding:15px; margin-bottom:15px; border-radius:5px;';
        panel.innerHTML = `
            <div style="display:flex; gap:15px; align-items:flex-start; flex-wrap:wrap;">
                <div style="flex-grow: 1; min-width: 260px;">
                    <label style="font-weight:bold; font-size:14px;">Lista de Seriales (Operaciones Masivas 5x):</label>
                    <textarea id="vm-wan-seriales-input" class="form-control" style="height: 112px; font-family:monospace;" placeholder="Pega los seriales aquí..."></textarea>
                </div>
                <div style="display:flex; flex-direction:column; gap:8px; margin-top:24px; min-width:210px;">
                    <button id="vm-btn-consumo" class="btn btn-primary" style="font-weight:bold; width:100%; background:#1ab394; border-color:#1ab394;">CSV Consumo (Último día)</button>
                    <button id="vm-btn-wan" class="btn btn-info" style="font-weight:bold; width:100%; background:#1c84c6; border-color:#1c84c6; color:#fff;">CSV WAN (IPs OLT)</button>
                    <button id="vm-btn-reregister" class="btn btn-warning" style="font-weight:bold; width:100%; background:#f8ac59; border-color:#f8ac59; color:#fff;">Re-registrar ONTs</button>
                </div>
            </div>
            <div id="vm-wan-log" style="font-size:11px; color:#555; margin-top:6px;">Procesamiento paralelo (${CONCURRENCY} en ${CONCURRENCY}, hasta ${MAX_RETRIES} intentos por petición).</div>
        `;

        mainRow.parentNode.insertBefore(panel, mainRow);

        const btnConsumo = document.getElementById('vm-btn-consumo');
        const btnWan = document.getElementById('vm-btn-wan');
        const btnReRegister = document.getElementById('vm-btn-reregister');
        const logEl = document.getElementById('vm-wan-log');

        const setButtonsDisabled = (disabled) => {
            btnConsumo.disabled = disabled;
            btnWan.disabled = disabled;
            btnReRegister.disabled = disabled;
        };

        async function procesarSerial(s, modo, ctx) {
            const { baseUrl, headers, filters, signal, setEstadoActivo } = ctx;

            const fila = {
                serial: s,
                status: 'ERROR/NO ENCONTRADO',
                cliente: '',
                plan: '',
                olt: '',
                rx: '',
                tx: '',
                // Modo WAN
                ip_internet: 'N/A',
                ip_tr069: 'N/A',
                ip_voip: 'N/A',
                // Modo Consumo
                ultimo_dia: 'N/A',
                subida_gb: 'N/A',
                bajada_gb: 'N/A',
                total_gb: 'N/A',
                // Modo Re-registro
                onu_id: '',
                re_response: 'N/A',
                re_scheduled: 'N/A',
                re_detalle: 'N/A'
            };

            let ontData;
            try {
                setEstadoActivo(s, 'Localizando');
                const locateUrl = `${baseUrl}/api/fttx/locate-ont-by-serial-number/${encodeURIComponent(s)}?filter=${filters.locate}`;
                const locateRes = await fetchWithRetry(
                    locateUrl,
                    headers,
                    FETCH_TIMEOUT_MS,
                    signal,
                    (intento, max) => setEstadoActivo(s, `Locate ${intento}/${max}`)
                );

                if (locateRes.status === 404) {
                    fila.status = 'NO ENCONTRADO';
                    fila.re_detalle = 'Serial no encontrado';
                    return fila;
                }

                if (!locateRes.ok) {
                    fila.status = `ERROR HTTP ${locateRes.status}`;
                    fila.re_detalle = `Locate HTTP ${locateRes.status}`;
                    return fila;
                }

                ontData = await locateRes.json();
            } catch (err) {
                if (err instanceof AuthExpiredError || signal.aborted) throw err;
                console.warn(`Error locate-ont para ${s}:`, err);
                fila.status = err.name === 'TimeoutError' ? 'TIMEOUT' : 'ERROR RED';
                fila.re_detalle = err.name === 'TimeoutError' ? 'Timeout en localización' : 'Error de red en localización';
                return fila;
            }

            fila.status = (ontData?.generalStatus || 'Desconocido').toUpperCase();
            fila.cliente = ontData?.dbClientName || '';
            fila.plan = ontData?.dbPackage || '';
            fila.olt = ontData?.requestedOlt || ontData?.dbOlt || '';
            fila.rx = ontData?.rxInDbm ?? ontData?.rx ?? '';
            fila.tx = ontData?.txInDbm ?? ontData?.tx ?? '';
            fila.onu_id = ontData?.dbOnuId ?? '';

            if (modo === 'consumo') {
                const terminalNodeId = ontData?.dbTerminalNodeId;
                if (!terminalNodeId) {
                    fila.ultimo_dia = 'Sin TerminalNode';
                    return fila;
                }

                setEstadoActivo(s, 'Consumo');
                const consUrl = `${baseUrl}/api/fttx/terminal-nodes/${encodeURIComponent(terminalNodeId)}/consumption?filter=${filters.consumption}`;
                try {
                    const consRes = await fetchWithRetry(
                        consUrl,
                        headers,
                        FETCH_TIMEOUT_MS,
                        signal,
                        (intento, max) => setEstadoActivo(s, `Consumo ${intento}/${max}`)
                    );

                    if (consRes.ok) {
                        const consData = await consRes.json();
                        const ultimo = parseLastConsumption(consData);
                        fila.ultimo_dia = ultimo.fecha;
                        fila.subida_gb = ultimo.upGb;
                        fila.bajada_gb = ultimo.downGb;
                        fila.total_gb = ultimo.totalGb;
                    } else {
                        fila.ultimo_dia = `Error HTTP ${consRes.status}`;
                    }
                } catch (consErr) {
                    if (consErr instanceof AuthExpiredError || signal.aborted) throw consErr;
                    console.warn(`Error Consumo para ${s}:`, consErr);
                    fila.ultimo_dia = consErr.name === 'TimeoutError' ? 'Timeout Consumo' : 'Error Consumo';
                }
            } else if (modo === 'wan') {
                const oltId = ontData?.dbOltId || ontData?.requestedOltId;
                if (fila.status !== 'ONLINE' || !oltId) {
                    return fila;
                }

                setEstadoActivo(s, 'WAN');
                const wanUrl = `${baseUrl}/api/fttx/olts/${encodeURIComponent(oltId)}/wan-info/${encodeURIComponent(s)}?filter=${filters.wan}`;
                try {
                    const wanRes = await fetchWithRetry(
                        wanUrl,
                        headers,
                        FETCH_TIMEOUT_MS,
                        signal,
                        (intento, max) => setEstadoActivo(s, `WAN ${intento}/${max}`)
                    );

                    if (wanRes.ok) {
                        const wanData = await wanRes.json();
                        const ips = parseWanInfo(wanData?.response);
                        fila.ip_internet = ips.internet;
                        fila.ip_tr069 = ips.tr069;
                        fila.ip_voip = ips.voip;
                    } else {
                        fila.ip_internet = `Error HTTP ${wanRes.status}`;
                        fila.ip_tr069 = fila.ip_internet;
                        fila.ip_voip = fila.ip_internet;
                    }
                } catch (wanErr) {
                    if (wanErr instanceof AuthExpiredError || signal.aborted) throw wanErr;
                    console.warn(`Error WAN para ${s}:`, wanErr);
                    fila.ip_internet = wanErr.name === 'TimeoutError' ? 'Timeout WAN' : 'Error WAN';
                    fila.ip_tr069 = fila.ip_internet;
                    fila.ip_voip = fila.ip_internet;
                }
            } else if (modo === 'reregister') {
                const onuId = ontData?.dbOnuId;
                if (!onuId) {
                    fila.re_detalle = 'Sin dbOnuId';
                    return fila;
                }

                setEstadoActivo(s, 'Re-registrando');
                const reRegUrl = `${baseUrl}/api/fttx/optical-devices/${encodeURIComponent(onuId)}/re-register?filter=${filters.reregister}`;
                try {
                    const reRegRes = await fetchWithRetry(
                        reRegUrl,
                        headers,
                        FETCH_TIMEOUT_MS,
                        signal,
                        (intento, max) => setEstadoActivo(s, `Re-reg ${intento}/${max}`)
                    );

                    if (reRegRes.ok) {
                        const reRegData = await reRegRes.json();
                        fila.re_response = reRegData?.response ?? 'N/A';
                        fila.re_scheduled = reRegData?.scheduled ?? 'N/A';
                        fila.re_detalle = (reRegData?.response && reRegData?.scheduled)
                            ? 'OK'
                            : (reRegData?.message || 'Revisar respuesta');
                    } else {
                        let errMsg = `HTTP ${reRegRes.status}`;
                        try {
                            const errJson = await reRegRes.json();
                            if (errJson?.error?.message || errJson?.message) {
                                errMsg = errJson?.error?.message || errJson?.message;
                            }
                        } catch {}
                        fila.re_response = 'false';
                        fila.re_scheduled = 'false';
                        fila.re_detalle = errMsg;
                    }
                } catch (reRegErr) {
                    if (reRegErr instanceof AuthExpiredError || signal.aborted) throw reRegErr;
                    console.warn(`Error Re-registro para ${s}:`, reRegErr);
                    fila.re_response = 'Error';
                    fila.re_scheduled = 'Error';
                    fila.re_detalle = reRegErr.name === 'TimeoutError' ? 'Timeout Re-registro' : 'Error Re-registro';
                }
            }

            return fila;
        }

        async function ejecutarLote(modo) {
            const inputTxt = document.getElementById('vm-wan-seriales-input').value;
            const seriales = inputTxt
                .split(/[\s,;]+/)
                .map(s => s.trim().toUpperCase())
                .filter(s => s.length > 0);

            if (seriales.length === 0) return alert('No hay seriales para procesar.');

            if (modo === 'reregister') {
                const unicos = new Set(seriales).size;
                if (!confirm(`¿Confirmas ejecutar el RE-REGISTRO masivo para ${unicos} serial(es) único(s)?`)) {
                    return;
                }
            }

            const token = getAuthToken();
            if (!token) {
                alert('No se pudo encontrar el token de acceso. Por favor, asegúrate de haber iniciado sesión.');
                return;
            }

            const configVisual = {
                consumo: {
                    titulo: `Consultando Estado y Consumo (${CONCURRENCY}x)...`,
                    color: '#1ab394',
                    archivo: 'Consumo',
                    etiqueta: 'Consumo'
                },
                wan: {
                    titulo: `Consultando APIs y Datos WAN (${CONCURRENCY}x)...`,
                    color: '#1c84c6',
                    archivo: 'WAN',
                    etiqueta: 'WAN'
                },
                reregister: {
                    titulo: `Ejecutando Re-registro Masivo (${CONCURRENCY}x)...`,
                    color: '#f8ac59',
                    archivo: 'ReRegistro',
                    etiqueta: 'Re-registro'
                }
            }[modo];

            const runController = new AbortController();
            const signal = runController.signal;
            setButtonsDisabled(true);

            const overlay = document.createElement('div');
            overlay.id = 'vm-wan-overlay';
            overlay.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.82); z-index:999999; display:flex; flex-direction:column; justify-content:center; align-items:center; color:white; font-family:sans-serif; padding:20px; text-align:center;';
            overlay.innerHTML = `
                <h2 style="color:${configVisual.color}; margin-bottom:6px;">${configVisual.titulo}</h2>
                <p id="vm-wan-p" style="font-size:15px; margin:4px 0;">Iniciando...</p>
                <p id="vm-wan-sub" style="font-size:12px; color:#ccc; max-width:650px; min-height:18px; margin:2px 0 8px 0;"></p>
                <div id="vm-wan-progress" style="width:320px; background:#444; border-radius:4px; height:8px;">
                    <div id="vm-wan-progress-bar" style="width:0%; height:8px; background:${configVisual.color}; border-radius:4px; transition: width 0.25s;"></div>
                </div>
                <button id="vm-wan-overlay-cancel" style="margin-top: 20px; padding: 8px 24px; background: #e74c3c; color: white; border: none; border-radius: 4px; font-size: 14px; font-weight: bold; cursor: pointer;">✖ Cancelar</button>
            `;
            document.body.appendChild(overlay);

            document.getElementById('vm-wan-overlay-cancel').onclick = () => {
                runController.abort(new DOMException('Cancelled by user', 'AbortError'));
            };

            const progressText = document.getElementById('vm-wan-p');
            const progressSub = document.getElementById('vm-wan-sub');
            const progressBar = document.getElementById('vm-wan-progress-bar');

            const resultadosPorIndice = new Array(seriales.length);
            const serialCache = new Map();
            const inFlight = new Map();
            const activos = new Map();
            let completados = 0;
            let siguienteIndice = 0;
            let authExpirada = false;

            const actualizarUI = () => {
                progressText.textContent = `Completados: ${completados}/${seriales.length}`;
                progressBar.style.width = `${(completados / seriales.length) * 100}%`;
                if (activos.size > 0) {
                    const resumen = Array.from(activos.entries())
                        .map(([ser, est]) => `${ser} (${est})`)
                        .join(' | ');
                    progressSub.textContent = `En curso: ${resumen}`;
                } else {
                    progressSub.textContent = '';
                }
            };

            const setEstadoActivo = (s, estado) => {
                if (activos.has(s)) {
                    activos.set(s, estado);
                    actualizarUI();
                }
            };

            const ctx = {
                baseUrl: window.location.origin,
                headers: {
                    'accept': 'application/json, text/plain, */*',
                    'x-access-token': token
                },
                filters: {
                    locate: encodeURIComponent(JSON.stringify({ include: {} })),
                    wan: encodeURIComponent(JSON.stringify({ where: { or: [{ language: 'ES' }, { language: null }] } })),
                    consumption: encodeURIComponent(JSON.stringify({ order: 'consumptionDay ASC', include: {} })),
                    reregister: encodeURIComponent(JSON.stringify({ limit: 100, order: 'startDate DESC' }))
                },
                signal,
                setEstadoActivo
            };

            async function obtenerOProcesar(s) {
                if (serialCache.has(s)) {
                    return { ...serialCache.get(s) };
                }
                if (inFlight.has(s)) {
                    const res = await inFlight.get(s);
                    return { ...res };
                }

                const promise = (async () => {
                    const fila = await procesarSerial(s, modo, ctx);
                    if (!signal.aborted && !authExpirada) {
                        serialCache.set(s, fila);
                    }
                    return fila;
                })();

                inFlight.set(s, promise);
                try {
                    const res = await promise;
                    return { ...res };
                } finally {
                    inFlight.delete(s);
                }
            }

            async function worker() {
                while (!signal.aborted && !authExpirada) {
                    const idx = siguienteIndice++;
                    if (idx >= seriales.length) break;

                    const s = seriales[idx];
                    activos.set(s, serialCache.has(s) ? 'Caché' : 'Iniciando');
                    actualizarUI();

                    try {
                        const fila = await obtenerOProcesar(s);
                        resultadosPorIndice[idx] = fila;
                        completados++;
                    } catch (err) {
                        if (err instanceof AuthExpiredError) {
                            authExpirada = true;
                            runController.abort(new DOMException('Auth expired', 'AbortError'));
                            break;
                        }
                        if (signal.aborted || err.name === 'AbortError') break;
                        console.error(`Fallo inesperado en ${s}:`, err);
                    } finally {
                        activos.delete(s);
                        actualizarUI();
                    }

                    if (!signal.aborted && !authExpirada && siguienteIndice < seriales.length) {
                        try {
                            await sleepAbortable(TASK_COOLDOWN_MS, signal);
                        } catch {
                            break;
                        }
                    }
                }
            }

            try {
                const numWorkers = Math.min(CONCURRENCY, seriales.length);
                await Promise.all(Array.from({ length: numWorkers }, () => worker()));
            } finally {
                overlay.remove();
                setButtonsDisabled(false);
            }

            if (authExpirada) {
                alert('Tu sesión ha expirado (HTTP 401/403). Recarga la página e inicia sesión nuevamente.');
            }

            const resultados = resultadosPorIndice.filter(Boolean);

            if (resultados.length > 0) {
                const headersCsv = {
                    consumo: 'Serial,Status,Cliente,Plan,OLT,RX,TX,Ultimo_Dia,Subida_GB,Bajada_GB,Total_GB',
                    wan: 'Serial,Status,Cliente,OLT,RX,TX,IP_Internet,IP_TR069,IP_VoIP',
                    reregister: 'Serial,Status,Cliente,OLT,ID_Dispositivo,Response,Scheduled,Detalle'
                };
                const lines = [headersCsv[modo]];

                for (const row of resultados) {
                    if (modo === 'consumo') {
                        lines.push([
                            escapeCsvCell(row.serial),
                            escapeCsvCell(row.status),
                            escapeCsvCell(row.cliente),
                            escapeCsvCell(row.plan),
                            escapeCsvCell(row.olt),
                            escapeCsvCell(row.rx),
                            escapeCsvCell(row.tx),
                            escapeCsvCell(row.ultimo_dia),
                            escapeCsvCell(row.subida_gb),
                            escapeCsvCell(row.bajada_gb),
                            escapeCsvCell(row.total_gb)
                        ].join(','));
                    } else if (modo === 'wan') {
                        lines.push([
                            escapeCsvCell(row.serial),
                            escapeCsvCell(row.status),
                            escapeCsvCell(row.cliente),
                            escapeCsvCell(row.olt),
                            escapeCsvCell(row.rx),
                            escapeCsvCell(row.tx),
                            escapeCsvCell(row.ip_internet),
                            escapeCsvCell(row.ip_tr069),
                            escapeCsvCell(row.ip_voip)
                        ].join(','));
                    } else {
                        lines.push([
                            escapeCsvCell(row.serial),
                            escapeCsvCell(row.status),
                            escapeCsvCell(row.cliente),
                            escapeCsvCell(row.olt),
                            escapeCsvCell(row.onu_id),
                            escapeCsvCell(row.re_response),
                            escapeCsvCell(row.re_scheduled),
                            escapeCsvCell(row.re_detalle)
                        ].join(','));
                    }
                }

                const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = `Reporte_ONTs_${configVisual.archivo}_${Date.now()}.csv`;
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            }

            if (logEl) {
                logEl.textContent = authExpirada
                    ? 'Detenido por sesión expirada.'
                    : signal.aborted
                        ? `Cancelado por el usuario (${resultados.length}/${seriales.length} procesados).`
                        : `Completado (${configVisual.etiqueta}): ${resultados.length}/${seriales.length} seriales procesados.`;
            }
        }

        btnConsumo.addEventListener('click', () => ejecutarLote('consumo'));
        btnWan.addEventListener('click', () => ejecutarLote('wan'));
        btnReRegister.addEventListener('click', () => ejecutarLote('reregister'));
    }

    setTimeout(inyectarPanel, 1500);
})();
