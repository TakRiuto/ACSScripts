// ==UserScript==
// @name        Multi-Locate ONT - Híbrido (Consumo / WAN)
// @namespace   Violentmonkey Scripts
// @match       *://190.153.58.82/fttx/locate-ont*
// @grant       none
// @version     5.0
// @author      Ing. Adrian Leon (Modificado: Modo Híbrido)
// @updateURL    https://raw.githubusercontent.com/TakRiuto/ACSScripts/release/MultiONTWan.user.js
// @downloadURL  https://raw.githubusercontent.com/TakRiuto/ACSScripts/release/MultiONTWan.user.js
// @icon         https://avatars.githubusercontent.com/u/20828447?v=4
// ==/UserScript==

(function () {
    'use strict';

    const FETCH_TIMEOUT_MS = 20000;
    const DELAY_WAN_MS = 1000;
    const DELAY_CONSUMO_MS = 400;
    const RETRY_DELAY_MS = 2000;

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

    // Extrae el último registro diario de consumo en GB (base decimal: 1 GB = 1e9 bytes)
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
                    <label style="font-weight:bold; font-size:14px;">Lista de Seriales (Reporte Masivo):</label>
                    <textarea id="vm-wan-seriales-input" class="form-control" style="height: 100px; font-family:monospace;" placeholder="Pega los seriales aquí..."></textarea>
                </div>
                <div style="display:flex; flex-direction:column; gap:10px; margin-top:4px; min-width:210px;">
                    <div style="background:#fff; border:1px solid #ddd; border-radius:4px; padding:8px 10px;">
                        <div style="font-weight:bold; font-size:12px; margin-bottom:5px; color:#333;">Modo de consulta:</div>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:normal; margin:0 0 4px 0; cursor:pointer;">
                            <input type="radio" name="vm-modo-consulta" value="consumo" checked>
                            <span>Consumo (Último día)</span>
                        </label>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:normal; margin:0; cursor:pointer;">
                            <input type="radio" name="vm-modo-consulta" value="wan">
                            <span>WAN (IPs OLT)</span>
                        </label>
                    </div>
                    <button id="vm-wan-btn-start" class="btn btn-primary" style="font-weight:bold; width:100%; background:#1ab394; border-color:#1ab394;">Generar CSV Consumo</button>
                </div>
            </div>
            <div id="vm-wan-log" style="font-size:11px; color:#555; margin-top:6px;">Modo Consumo: consulta estado (ONLINE/OFFLINE) y consumo del último día registrado en GB.</div>
        `;

        mainRow.parentNode.insertBefore(panel, mainRow);

        const btnStart = document.getElementById('vm-wan-btn-start');
        const logEl = document.getElementById('vm-wan-log');
        const radiosModo = panel.querySelectorAll('input[name="vm-modo-consulta"]');

        const obtenerModo = () => {
            const seleccionado = panel.querySelector('input[name="vm-modo-consulta"]:checked');
            return seleccionado ? seleccionado.value : 'consumo';
        };

        radiosModo.forEach(radio => {
            radio.addEventListener('change', () => {
                const modo = obtenerModo();
                if (modo === 'consumo') {
                    btnStart.textContent = 'Generar CSV Consumo';
                    btnStart.style.background = '#1ab394';
                    btnStart.style.borderColor = '#1ab394';
                    panel.style.borderColor = '#1ab394';
                    logEl.textContent = 'Modo Consumo: consulta estado (ONLINE/OFFLINE) y consumo del último día registrado en GB.';
                } else {
                    btnStart.textContent = 'Generar CSV WAN';
                    btnStart.style.background = '#1c84c6';
                    btnStart.style.borderColor = '#1c84c6';
                    panel.style.borderColor = '#1c84c6';
                    logEl.textContent = 'Modo WAN: consulta estado y direcciones IP en servicios WAN para ONTs Online.';
                }
            });
        });

        btnStart.addEventListener('click', async function () {
            const inputTxt = document.getElementById('vm-wan-seriales-input').value;
            const seriales = inputTxt
                .split(/[\s,;]+/)
                .map(s => s.trim().toUpperCase())
                .filter(s => s.length > 0);

            if (seriales.length === 0) return alert('No hay seriales para buscar.');

            const token = getAuthToken();
            if (!token) {
                alert('No se pudo encontrar el token de acceso. Por favor, asegúrate de haber iniciado sesión.');
                return;
            }

            const modo = obtenerModo();
            const esConsumo = modo === 'consumo';
            const accentColor = esConsumo ? '#1ab394' : '#1c84c6';
            const delayBetweenOnts = esConsumo ? DELAY_CONSUMO_MS : DELAY_WAN_MS;

            const runController = new AbortController();
            const signal = runController.signal;
            btnStart.disabled = true;

            const overlay = document.createElement('div');
            overlay.id = 'vm-wan-overlay';
            overlay.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:999999; display:flex; flex-direction:column; justify-content:center; align-items:center; color:white; font-family:sans-serif;';
            overlay.innerHTML = `
                <h2 style="color:${accentColor};">${esConsumo ? 'Consultando Estado y Consumo...' : 'Consultando APIs y Datos WAN...'}</h2>
                <p id="vm-wan-p">Iniciando...</p>
                <div id="vm-wan-progress" style="width:300px; background:#444; border-radius:4px; margin-top:10px; height:8px;">
                    <div id="vm-wan-progress-bar" style="width:0%; height:8px; background:${accentColor}; border-radius:4px; transition: width 0.3s;"></div>
                </div>
                <button id="vm-wan-overlay-cancel" style="margin-top: 20px; padding: 8px 24px; background: #e74c3c; color: white; border: none; border-radius: 4px; font-size: 14px; font-weight: bold; cursor: pointer;">✖ Cancelar</button>
            `;
            document.body.appendChild(overlay);

            document.getElementById('vm-wan-overlay-cancel').onclick = () => {
                runController.abort(new DOMException('Cancelled by user', 'AbortError'));
            };

            const baseUrl = window.location.origin;
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-access-token': token
            };

            const resultados = [];
            const serialCache = new Map();
            let authExpirada = false;

            const progressText = document.getElementById('vm-wan-p');
            const progressBar = document.getElementById('vm-wan-progress-bar');
            const locateFilter = encodeURIComponent(JSON.stringify({ include: {} }));
            const wanFilter = encodeURIComponent(JSON.stringify({ where: { or: [{ language: 'ES' }, { language: null }] } }));
            const consumptionFilter = encodeURIComponent(JSON.stringify({ order: 'consumptionDay ASC', include: {} }));

            try {
                for (let i = 0; i < seriales.length; i++) {
                    if (signal.aborted) break;

                    const s = seriales[i];
                    progressBar.style.width = `${((i + 1) / seriales.length) * 100}%`;

                    if (serialCache.has(s)) {
                        progressText.textContent = `Caché (${i + 1}/${seriales.length}): ${s}`;
                        resultados.push({ ...serialCache.get(s) });
                        continue;
                    }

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
                        total_gb: 'N/A'
                    };
                    let ontEncontrada = false;

                    for (let intento = 1; intento <= 3; intento++) {
                        if (signal.aborted) break;

                        progressText.textContent = `Procesando (${i + 1}/${seriales.length}): ${s}${intento > 1 ? ` (Reintento ${intento}/3)` : ''}`;

                        try {
                            const locateRes = await fetchWithTimeout(
                                `${baseUrl}/api/fttx/locate-ont-by-serial-number/${encodeURIComponent(s)}?filter=${locateFilter}`,
                                headers,
                                FETCH_TIMEOUT_MS,
                                signal
                            );

                            if (locateRes.status === 401 || locateRes.status === 403) {
                                authExpirada = true;
                                break;
                            }

                            if (locateRes.status === 404) {
                                fila.status = 'NO ENCONTRADO';
                                ontEncontrada = true;
                                break;
                            }

                            if (!locateRes.ok) throw new Error(`Locate ONT HTTP ${locateRes.status}`);

                            const ontData = await locateRes.json();
                            fila.status = (ontData?.generalStatus || 'Desconocido').toUpperCase();
                            fila.cliente = ontData?.dbClientName || '';
                            fila.plan = ontData?.dbPackage || '';
                            fila.olt = ontData?.requestedOlt || ontData?.dbOlt || '';
                            fila.rx = ontData?.rxInDbm ?? ontData?.rx ?? '';
                            fila.tx = ontData?.txInDbm ?? ontData?.tx ?? '';

                            if (esConsumo) {
                                const terminalNodeId = ontData?.dbTerminalNodeId;

                                if (terminalNodeId) {
                                    progressText.textContent = `Consultando Consumo (${i + 1}/${seriales.length}): ${s}...`;
                                    const consUrl = `${baseUrl}/api/fttx/terminal-nodes/${encodeURIComponent(terminalNodeId)}/consumption?filter=${consumptionFilter}`;

                                    try {
                                        const consRes = await fetchWithTimeout(consUrl, headers, FETCH_TIMEOUT_MS, signal);

                                        if (consRes.status === 401 || consRes.status === 403) {
                                            authExpirada = true;
                                            break;
                                        }

                                        if (consRes.ok) {
                                            const consData = await consRes.json();
                                            const ultimo = parseLastConsumption(consData);
                                            fila.ultimo_dia = ultimo.fecha;
                                            fila.subida_gb = ultimo.upGb;
                                            fila.bajada_gb = ultimo.downGb;
                                            fila.total_gb = ultimo.totalGb;
                                        } else {
                                            fila.ultimo_dia = 'Error Consumo';
                                        }
                                    } catch (consErr) {
                                        if (signal.aborted) throw consErr;
                                        console.warn(`Error Consumo para ${s}:`, consErr);
                                        fila.ultimo_dia = consErr.name === 'TimeoutError' ? 'Timeout Consumo' : 'Error Consumo';
                                    }
                                } else {
                                    fila.ultimo_dia = 'Sin TerminalNode';
                                }
                            } else {
                                const oltId = ontData?.dbOltId || ontData?.requestedOltId;

                                if (fila.status === 'ONLINE' && oltId) {
                                    progressText.textContent = `Consultando WAN (${i + 1}/${seriales.length}): ${s}...`;

                                    const wanUrl = `${baseUrl}/api/fttx/olts/${encodeURIComponent(oltId)}/wan-info/${encodeURIComponent(s)}?filter=${wanFilter}`;
                                    try {
                                        const wanRes = await fetchWithTimeout(wanUrl, headers, FETCH_TIMEOUT_MS, signal);

                                        if (wanRes.status === 401 || wanRes.status === 403) {
                                            authExpirada = true;
                                            break;
                                        }

                                        if (wanRes.ok) {
                                            const wanData = await wanRes.json();
                                            const ips = parseWanInfo(wanData?.response);
                                            fila.ip_internet = ips.internet;
                                            fila.ip_tr069 = ips.tr069;
                                            fila.ip_voip = ips.voip;
                                        } else {
                                            fila.ip_internet = 'Error WAN';
                                            fila.ip_tr069 = 'Error WAN';
                                            fila.ip_voip = 'Error WAN';
                                        }
                                    } catch (wanErr) {
                                        if (signal.aborted) throw wanErr;
                                        console.warn(`Error WAN para ${s}:`, wanErr);
                                        fila.ip_internet = wanErr.name === 'TimeoutError' ? 'Timeout WAN' : 'Error WAN';
                                        fila.ip_tr069 = fila.ip_internet;
                                        fila.ip_voip = fila.ip_internet;
                                    }
                                }
                            }

                            ontEncontrada = true;
                            break;
                        } catch (e) {
                            if (signal.aborted) break;
                            console.warn(`Intento ${intento} fallido para ${s}:`, e);
                            if (intento < 3) {
                                try {
                                    await sleepAbortable(RETRY_DELAY_MS, signal);
                                } catch {
                                    break;
                                }
                            }
                        }
                    }

                    if (authExpirada || signal.aborted) break;

                    if (ontEncontrada || fila.status === 'ERROR/NO ENCONTRADO') {
                        serialCache.set(s, fila);
                        resultados.push(fila);
                    }

                    if (i < seriales.length - 1) {
                        try {
                            await sleepAbortable(delayBetweenOnts, signal);
                        } catch {
                            break;
                        }
                    }
                }
            } finally {
                overlay.remove();
                btnStart.disabled = false;
            }

            if (authExpirada) {
                alert('Tu sesión ha expirado (HTTP 401/403). Recarga la página e inicia sesión nuevamente.');
            }

            if (resultados.length > 0) {
                const lines = esConsumo
                    ? ['Serial,Status,Cliente,Plan,OLT,RX,TX,Ultimo_Dia,Subida_GB,Bajada_GB,Total_GB']
                    : ['Serial,Status,Cliente,OLT,RX,TX,IP_Internet,IP_TR069,IP_VoIP'];

                for (const row of resultados) {
                    if (esConsumo) {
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
                    } else {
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
                    }
                }

                const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = `Reporte_ONTs_${esConsumo ? 'Consumo' : 'WAN'}_${Date.now()}.csv`;
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            }

            if (logEl) {
                logEl.textContent = authExpirada
                    ? 'Detenido por sesión expirada.'
                    : signal.aborted
                        ? `Cancelado por el usuario (${resultados.length}/${seriales.length} exportados).`
                        : `Completado (${esConsumo ? 'Consumo' : 'WAN'}): ${resultados.length}/${seriales.length} seriales procesados.`;
            }
        });
    }

    setTimeout(inyectarPanel, 1500);
})();
