/**
 * Módulo Compartilhado de Análise de Riscos Meteorológicos.
 * Fornece métodos calibrados para identificação de eventos meteorológicos severos
 * com suporte a níveis de severidade independentes para cada instituto (INMET e DEFESA CIVIL RS).
 * 
 * @module riskAnalyzer
 */

import { getAlertEmoji } from '../clients/inmet_client.js';
import { evaluateDefesaCivilRisks } from '../clients/defesa_civil_client.js';
import { logUnknownAlert } from '../model/log_database.js';

/**
 * Severity ranking map for comparison.
 * OFF: 0, YELLOW: 1, ORANGE: 2, RED: 3, UNKNOWN: 4.
 * UNKNOWN outranks RED so unrecognized sources always alert (treated as
 * red-equivalent) regardless of the configured minimum severity.
 */
export const SEVERITY_LEVELS = {
    OFF: 0,
    YELLOW: 1,
    ORANGE: 2,
    RED: 3,
    UNKNOWN: 4
};

/**
 * Alert category definitions used for granular delivery preferences.
 * Every mapped event type groups into exactly one of these categories;
 * unmatched INMET warning descriptions fall back to 'chuva'.
 */
export const ALERT_CATEGORIES = {
    chuva: { emoji: '🌧️', label: 'Chuva e Alagamentos' },
    temperatura: { emoji: '🌡️', label: 'Temperatura (Frio e Calor)' },
    vento: { emoji: '💨', label: 'Ventos' },
    umidade: { emoji: '💧', label: 'Umidade do Ar' },
    rio: { emoji: '🌊', label: 'Nível dos Rios' }
};

/**
 * Resolves the alert category of a normalized risk event.
 * Producers attach an explicit `category` at creation (INMET mapping,
 * forecast numerics, Defesa Civil telemetry groups); that value wins.
 * Free-text keyword matching is a legacy fallback for events without one
 * (old snapshots, third-party shapes) and must never override it.
 *
 * @param {object} event - Normalized risk event.
 * @returns {string} Category id (see ALERT_CATEGORIES).
 */
export function getEventCategory(event = {}) {
    if (event && typeof event.category === 'string' && ALERT_CATEGORIES[event.category]) {
        return event.category;
    }
    const text = `${event.type || ''} ${event.details || ''} ${event.triggerReason || ''}`
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '');

    if (/elevac|\brio\b/.test(text)) return 'rio';
    if (/geada|frio|calor|temperatura|neve|congelamento/.test(text)) return 'temperatura';
    if (text.includes('umidade')) return 'umidade';
    if (/vento|vendaval|rajad/.test(text)) return 'vento';
    if (/chuva|tempestade|temporal|instabilidade|alagament|granizo/.test(text)) return 'chuva';
    return 'chuva';
}

/**
 * Classifies an INMET warning from its controlled vocabulary fields only
 * (`descricao` / `tipo`, e.g. 'Tempestade', 'Vendaval', 'Onda de Calor').
 * Free-text `riscos` / `details` boilerplate ('transporte rodoviário',
 * 'ventos superiores a 100 km/h') is deliberately ignored: it describes
 * consequences, not the hazard, and previously misclassified Tempestade
 * as river level via a `\brio\b` match on 'rodoviário' (2026-09-21).
 *
 * @param {Record<string, any>} [warning={}] - Raw INMET warning object.
 * @returns {string} Category id (see ALERT_CATEGORIES).
 */
export function classifyInmetWarningCategory(warning = {}) {
    const text = `${warning.descricao || ''} ${warning.tipo || ''}`
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '');
    if (/geada|frio|calor|temperatura|neve|congelamento/.test(text)) return 'temperatura';
    if (text.includes('umidade')) return 'umidade';
    if (/chuva|tempestade|temporal|trovoad|pancada|chuvoso|instabilidade|alagament|granizo/.test(text)) return 'chuva';
    if (/vento|vendav|rajad|ciclone/.test(text)) return 'vento';
    if (/elevac|\brio\b|enchente|inundac/.test(text)) return 'rio';
    return 'chuva';
}

/**
 * Returns a human-readable alert type label for presentation.
 * Combines the unified alert category (see ALERT_CATEGORIES) with the
 * provider's original type (INMET `tipo`) when it differs from the
 * normalized hazard name, so no source information is lost.
 *
 * @param {object} event - Normalized risk event.
 * @returns {string} Alert type label (e.g. "🌧️ Chuva e Alagamentos • Chuvas Intensas").
 */
export function getAlertTypeLabel(event = {}) {
    const categoryId = getEventCategory(event);
    const definition = ALERT_CATEGORIES[categoryId];
    const base = definition ? `${definition.emoji} ${definition.label}` : null;
    const raw = event.alertType || event.tipo || null;
    const normalizedType = event.type ? String(event.type).trim() : '';
    if (raw && String(raw).trim() && String(raw).trim() !== normalizedType) {
        return base ? `${base} • ${String(raw).trim()}` : String(raw).trim();
    }
    return base || normalizedType || '—';
}

/**
 * Normalizes input severity strings to canonical uppercase tiers.
 * 
 * @param {string|number} tier - Input tier representation.
 * @returns {'OFF' | 'YELLOW' | 'ORANGE' | 'RED'}
 */
export function normalizeSeverityTier(tier) {
    const upper = String(tier || '').toUpperCase().trim();
    if (upper === 'RED' || upper === 'VERMELHO' || upper === 'GRANDE PERIGO' || upper === 'EXTREMO') return 'RED';
    if (upper === 'ORANGE' || upper === 'LARANJA' || upper === 'PERIGO' || upper === 'ALERTA') return 'ORANGE';
    if (upper === 'YELLOW' || upper === 'AMARELO' || upper === 'PERIGO POTENCIAL' || upper === 'ATENCAO' || upper === 'ATENÇÃO') return 'YELLOW';
    return 'OFF';
}

/**
 * Creates a Date for a calendar timestamp reported in São Paulo local time.
 * INMET and Defesa Civil timestamps without an explicit offset use the
 * municipality's local timezone, while the process may run in a UTC container.
 *
 * @param {number} year - Calendar year.
 * @param {number} month - Calendar month, from 1 to 12.
 * @param {number} day - Calendar day.
 * @param {number} [hour=0] - Hour of day.
 * @param {number} [minute=0] - Minute of hour.
 * @param {number} [second=0] - Second of minute.
 * @returns {Date|null} Parsed timestamp or null when the calendar value is invalid.
 */
function createSaoPauloDate(year, month, day, hour = 0, minute = 0, second = 0) {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (
        !Number.isInteger(year) || year < 1 ||
        !Number.isInteger(month) || month < 1 || month > 12 ||
        !Number.isInteger(day) || day < 1 || day > lastDay ||
        !Number.isInteger(hour) || hour < 0 || hour > 23 ||
        !Number.isInteger(minute) || minute < 0 || minute > 59 ||
        !Number.isInteger(second) || second < 0 || second > 59
    ) {
        return null;
    }

    return new Date(
        `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` +
        `T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}-03:00`
    );
}

/**
 * Parses an INMET warning timestamp, accepting the documented ISO-like and
 * Brazilian formats. Values without an offset are interpreted as São Paulo time.
 *
 * @param {string|Date|null|undefined} value - Warning timestamp.
 * @returns {Date|null} Parsed timestamp or null when unavailable or invalid.
 */
export function parseWarningDate(value) {
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
    }
    if (value === null || value === undefined) return null;

    const text = String(value).trim();
    if (!text) return null;

    if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) {
        const parsed = new Date(text);
        return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    const isoMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
    const brazilianMatch = text.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
    const match = isoMatch || brazilianMatch;
    if (!match) return null;

    const year = Number(isoMatch ? match[1] : match[3]);
    const month = Number(match[2]);
    const day = Number(isoMatch ? match[3] : match[1]);
    const hour = Number(match[4] || 0);
    const minute = Number(match[5] || 0);
    const second = Number(match[6] || 0);
    return createSaoPauloDate(year, month, day, hour, minute, second);
}

/**
 * Builds a stable identity for one risk event across monitoring cycles.
 * - Provider identifiers (`eventId`) take precedence (INMET / Defesa Civil RS).
 * - Forecast-analysis events with an explicit `forecastDate` key on
 *   `FORECAST_ANALYSIS|type|cities|forecastDate|colorTier`, so multiple periods
 *   (`manhã`/`tarde`/`noite`) and cycles for the same city/date/severity dedupe
 *   into one alert while distinct dates, distinct cities, and severity
 *   escalations stay separate.
 * - Remaining events without `eventId` or `forecastDate` fall back to
 *   `source|type|cities|timeframe`.
 *
 * @param {object} event - Normalized risk event.
 * @returns {string} Stable event identity.
 */
export function getRiskEventKey(event = {}) {
    if (event.eventId) {
        return [event.source || '', event.eventId].join('|');
    }
    const cities = Array.isArray(event.affectedCities)
        ? event.affectedCities.join('|')
        : String(event.affectedCities || '');
    if (event.source === 'FORECAST_ANALYSIS' && event.forecastDate) {
        return [
            event.source,
            event.type || '',
            cities,
            event.forecastDate,
            event.colorTier || event.severity || ''
        ].join('|');
    }
    const fallbackIdentity = [event.type || '', cities, event.timeframe || ''].join('|');
    return [event.source || '', fallbackIdentity].join('|');
}

/**
 * Processa argumentos da linha de comando para obter o raio regional em KM.
 * O raio do serviço contínuo é gerenciado pelo banco de dados (system_settings);
 * esta função atende apenas à ferramenta CLI sob demanda.
 * 
 * @param {number} [defaultRadius=50] - Raio padrão caso não informado.
 * @returns {number} Raio em KM.
 */
export function parseRadiusArg(defaultRadius = 50) {
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith('--radius=') || arg.startsWith('--dist=') || arg.startsWith('--distance=')) {
            const val = parseInt(arg.split('=')[1], 10);
            if (!isNaN(val) && val > 0) return val;
        } else if (arg === '-r' || arg === '--radius' || arg === '-d' || arg === '--distance') {
            const val = parseInt(args[i + 1], 10);
            if (!isNaN(val) && val > 0) return val;
        } else if (!arg.startsWith('-')) {
            const val = parseInt(arg, 10);
            if (!isNaN(val) && val > 0) return val;
        }
    }

    return defaultRadius;
}

/**
 * Converte data da previsão no formato DD/MM/YYYY em objeto Date do JavaScript.
 * 
 * @param {string} dateStr - Data no formato DD/MM/YYYY.
 * @returns {Date|null} Objeto Date correspondente.
 */
export function parseForecastDate(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return null;
    const parts = dateStr.trim().split('/');
    if (parts.length !== 3) return null;
    const day = parseInt(parts[0], 10);
    const month = parseInt(parts[1], 10) - 1; // Mês base zero
    const year = parseInt(parts[2], 10);
    if (isNaN(day) || isNaN(month) || isNaN(year)) return null;
    return createSaoPauloDate(year, month + 1, day);
}

/**
 * Analisa os parâmetros de previsão meteorológica de um período/dia.
 *
 * @param {Record<string, any>} forecastDay - Dados de previsão.
 * @param {object} [context] - Contexto opcional para registro de desconhecidos.
 * @param {string} [context.city] - Nome do município.
 * @param {string} [context.dateStr] - Data da previsão (DD/MM/YYYY).
 * @param {string} [context.periodKey] - Chave do período (manha/tarde/noite).
 * @returns {Array<{ type: string, severity: 'LOW' | 'MODERATE' | 'HIGH', detail: string, category: string, severityScore?: number, unknown?: boolean }>}
 */
export function analyzeForecastRisks(forecastDay, context = {}) {
    const risks = [];
    if (!forecastDay) return risks;

    const summary = (forecastDay.resumo || '').toLowerCase();
    const tempMin = forecastDay.temp_min;
    const tempMax = forecastDay.temp_max;
    const humidityMin = forecastDay.umidade_min;
    const windInt = (forecastDay.int_vento || '').toLowerCase();

    // 1. Frio Extremo / Congelamento (puramente numérico — resumo vira só detail)
    if (tempMin !== undefined && tempMin <= 0) {
        risks.push({
            type: 'Frio Extremo / Risco de Congelamento',
            severity: 'HIGH',
            category: 'temperatura',
            severityScore: -tempMin,
            detail: `Temp. Mínima Extrema: ${tempMin}°C (${forecastDay.resumo || 'Frio crítico com risco de congelamento'})`
        });
    } else if (tempMin !== undefined && tempMin <= 4) {
        risks.push({
            type: 'Geada / Frio Típico de Inverno',
            severity: 'MODERATE',
            category: 'temperatura',
            severityScore: -tempMin,
            detail: `Temp. Mínima: ${tempMin}°C (${forecastDay.resumo || 'Temperatura baixa típica'})`
        });
    } else if (tempMin !== undefined && tempMin <= 8) {
        risks.push({
            type: 'Aviso de Baixa Temperatura',
            severity: 'LOW',
            category: 'temperatura',
            severityScore: -tempMin,
            detail: `Temp. Mínima: ${tempMin}°C`
        });
    }

    // 3. Onda de Calor Extrema
    if (tempMax !== undefined && tempMax >= 40) {
        risks.push({
            type: 'Onda de Calor Extrema / Risco à Saúde',
            severity: 'HIGH',
            category: 'temperatura',
            severityScore: tempMax,
            detail: `Temp. Máxima Extrema: ${tempMax}°C (Risco de estresse térmico em salas de aula)`
        });
    } else if (tempMax !== undefined && tempMax >= 34) {
        risks.push({
            type: 'Calor Intenso',
            severity: 'MODERATE',
            category: 'temperatura',
            severityScore: tempMax,
            detail: `Temp. Máxima: ${tempMax}°C`
        });
    }

    // 4. Baixa Umidade do Ar (Emergência: <= 12%)
    if (humidityMin !== undefined && humidityMin <= 12) {
        risks.push({
            type: 'Emergência de Baixa Umidade do Ar',
            severity: 'HIGH',
            category: 'umidade',
            severityScore: -humidityMin,
            detail: `Umidade Mínima Crítica: ${humidityMin}% (Suspensão de atividades físicas)`
        });
    } else if (humidityMin !== undefined && humidityMin <= 25) {
        risks.push({
            type: 'Aviso de Baixa Umidade Relativa do Ar',
            severity: 'MODERATE',
            category: 'umidade',
            severityScore: -humidityMin,
            detail: `Umidade Mínima: ${humidityMin}%`
        });
    }

    // 5. Ventos (puramente int_vento, sem resumo — resumo vira só detail)
    if (windInt.includes('muito forte')) {
        risks.push({
            type: 'Vendaval / Rajadas Destrutivas de Vento',
            severity: 'HIGH',
            category: 'vento',
            detail: `Intensidade do vento: ${forecastDay.int_vento || forecastDay.resumo}`
        });
    } else if (windInt.includes('forte') || windInt.includes('rajadas')) {
        risks.push({
            type: 'Ventos Fortes / Rajadas de Vento',
            severity: 'MODERATE',
            category: 'vento',
            detail: `Intensidade do vento: ${forecastDay.int_vento}`
        });
    }

    // 6. Vocabulário não reconhecido: apenas registra para análise, não gera alerta.
    // Forecast agora é puramente numérico (temp/umidade/vento); resumo é só detail.
    // Frases como "Muitas nuvens", "Encoberto", "Encoberto com chuvisco" são benignas e não geram UNKNOWN.
    if (risks.length === 0 && summary) {
        const benign = /sol|céu|ceu|claro|limpo|nuvem|nuvens|nublado|encobert|chuvisco|garoa/.test(summary);
        if (!benign) {
            try {
                logUnknownAlert({
                    dedupeKey: `inmet_forecast:${context.city || forecastDay.ibgeCode || 'desconhecida'}:${context.dateStr || ''}:${context.periodKey || 'dia'}:${summary}`,
                    sourceType: 'inmet_forecast',
                    externalId: String(forecastDay.ibgeCode || ''),
                    rawText: String(forecastDay.resumo || ''),
                    city: context.city || null
                });
            } catch {}
        }
    }

    return risks;
}

/**
 * Avalia fontes de risco meteorológico com níveis de severidade independentes para cada instituto.
 *
 * @param {object} params
 * @param {Array<object>} [params.regionalWarnings] - Avisos ativos do INMET.
 * @param {Array<object>} [params.regionalForecasts] - Previsões por município.
 * @param {Array<object>} [params.defesaCivilTelemetry] - Dados de telemetria da Defesa Civil RS.
 * @param {'RED' | 'ORANGE' | 'YELLOW' | 'OFF'} [params.inmetMinSeverity='RED'] - Nível mínimo para alertas INMET.
 * @param {'RED' | 'ORANGE' | 'YELLOW' | 'OFF'} [params.defesaCivilMinSeverity='ORANGE'] - Nível mínimo para Defesa Civil RS.
 * @param {Date} [params.now] - Data/hora de referência.
 * @returns {Array<object>} Lista de eventos de risco que atingiram o limiar configurado.
 */
export function evaluateHighRisksIn24hWindow({
    regionalWarnings = [],
    regionalForecasts = [],
    defesaCivilTelemetry = [],
    inmetMinSeverity = 'RED',
    defesaCivilMinSeverity = 'ORANGE',
    now = new Date()
}) {
    const inmetRank = SEVERITY_LEVELS[normalizeSeverityTier(inmetMinSeverity)] ?? SEVERITY_LEVELS.RED;
    const dcRank = SEVERITY_LEVELS[normalizeSeverityTier(defesaCivilMinSeverity)] ?? SEVERITY_LEVELS.ORANGE;

    const highRiskEvents = [];
    const forecastSeverityScores = new WeakMap();
    const windowStart = now.getTime();
    const windowEnd = now.getTime() + (24 * 60 * 60 * 1000); // 24 horas

    // 1. Filtrar Avisos Oficiais do INMET conforme inmetMinSeverity
    if (inmetRank > 0) {
        for (const warning of regionalWarnings) {
            const warningStart = parseWarningDate(warning.inicio || warning.hora_inicio);
            const warningEnd = parseWarningDate(warning.fim || warning.hora_fim);
            const warningOverlapsWindow =
                (!warningStart || warningStart.getTime() <= windowEnd) &&
                (!warningEnd || warningEnd.getTime() >= windowStart);

            if (!warningOverlapsWindow) continue;

            const severidade = String(warning.severidade || '').toLowerCase();
            const avisoCor = String(warning.aviso_cor || '').toUpperCase();

            let warningTier;
            if (avisoCor === '#FF0000' || avisoCor === '#F80703' || severidade.includes('grande perigo') || severidade.includes('extremo')) {
                warningTier = 'RED';
            } else if (avisoCor === '#F96602' || (severidade.includes('perigo') && !severidade.includes('potencial'))) {
                warningTier = 'ORANGE';
            } else if (avisoCor === '#FFFE00' || severidade.includes('potencial') || severidade.includes('moderado')) {
                warningTier = 'YELLOW';
            } else {
                // Real fallback: unrecognized color AND severity vocabulary.
                warningTier = 'UNKNOWN';
                try {
                    logUnknownAlert({
                        dedupeKey: `inmet_warning:${warning.id_aviso || warning.codigo || `${avisoCor}|${severidade}|${warning.descricao || warning.tipo || ''}`}`,
                        sourceType: 'inmet_warning',
                        externalId: String(warning.id_aviso || warning.codigo || ''),
                        rawColor: avisoCor,
                        rawSeverity: String(warning.severidade || ''),
                        rawText: String(warning.descricao || warning.tipo || '')
                    });
                } catch {}
            }

            const warningRank = SEVERITY_LEVELS[warningTier] || 1;
            if (warningRank >= inmetRank) {
                const risksText = Array.isArray(warning.riscos) ? warning.riscos.join(' | ') : (warning.riscos || '');
                const severityFallback = warningTier === 'RED'
                    ? 'Grande Perigo'
                    : (warningTier === 'ORANGE' ? 'Perigo' : (warningTier === 'YELLOW' ? 'Perigo Potencial' : 'Unknown'));
                highRiskEvents.push({
                    source: 'INMET_OFFICIAL_WARNING',
                    eventId: warning.id_aviso || warning.codigo || null,
                    type: warning.descricao || warning.tipo || 'Aviso Meteorológico (INMET)',
                    alertType: warning.tipo || null,
                    category: classifyInmetWarningCategory(warning),
                    severity: warning.severidade || severityFallback,
                    colorTier: warningTier,
                    emoji: warningTier === 'UNKNOWN' ? '❓' : getAlertEmoji(warning),
                    affectedCities: warning.affectedRegionalCities || [],
                    timeframe: `${warning.inicio || warning.hora_inicio || 'Agora'} -> ${warning.fim || warning.hora_fim || 'Próximas horas'}`,
                    details: risksText || 'Aviso oficial emitido pelo INMET.',
                    triggerReason: warningTier === 'UNKNOWN'
                        ? `INMET emitiu um aviso com cor/severidade não reconhecida pelo classificador — revisar manualmente.`
                        : `INMET (${warning.severidade || warningTier}) ativo na região.`
                });
            }
        }
    }

    // 2. Avaliar Telemetria e Alertas da DEFESA CIVIL RS conforme defesaCivilMinSeverity
    if (dcRank > 0 && Array.isArray(defesaCivilTelemetry) && defesaCivilTelemetry.length > 0) {
        const dcRisks = evaluateDefesaCivilRisks(defesaCivilTelemetry);
        for (const dcr of dcRisks) {
            const dcrRank = SEVERITY_LEVELS[dcr.colorTier] || 2;
            if (dcrRank >= dcRank) {
                highRiskEvents.push(dcr);
            }
        }
    }

    // 3. Analisar Previsões nos Municípios para a janela de 24h
    if (inmetRank > 0) {
        for (const cityData of regionalForecasts) {
            const cityName = cityData.name;
            const forecast = cityData.forecast || {};

            for (const [dateStr, dayData] of Object.entries(forecast)) {
                const forecastDate = parseForecastDate(dateStr);
                if (!forecastDate) continue;

                const dayStart = forecastDate.getTime();
                const dayEnd = dayStart + (24 * 60 * 60 * 1000) - 1;
                const periodDefinitions = [
                    { key: 'manha', label: 'manhã', startHour: 6, endHour: 12 },
                    { key: 'tarde', label: 'tarde', startHour: 12, endHour: 18 },
                    { key: 'noite', label: 'noite', startHour: 18, endHour: 24 }
                ];
                const definedPeriods = periodDefinitions
                    .filter(periodDefinition => dayData?.[periodDefinition.key])
                    .map(periodDefinition => ({
                        ...periodDefinition,
                        data: dayData[periodDefinition.key]
                    }));
                const periods = definedPeriods.length > 0
                    ? definedPeriods
                    : [{ key: null, label: null, startHour: 0, endHour: 24, data: dayData }];

                for (const period of periods) {
                    const periodStart = dayStart + (period.startHour * 60 * 60 * 1000);
                    const periodEnd = dayStart + (period.endHour * 60 * 60 * 1000) - 1;
                    const overlaps24hWindow = periodStart <= windowEnd && periodEnd >= windowStart;

                    if (!overlaps24hWindow) continue;

                    const risks = analyzeForecastRisks(period.data, {
                        city: cityName,
                        dateStr,
                        periodKey: period.key
                    });
                    const matchingRisks = risks.filter(r => {
                        if (r.unknown !== undefined) return r.unknown === true;
                        if (r.severity === 'HIGH') return inmetRank <= SEVERITY_LEVELS.RED;
                        if (r.severity === 'MODERATE') return inmetRank <= SEVERITY_LEVELS.ORANGE;
                        if (r.severity === 'LOW') return inmetRank <= SEVERITY_LEVELS.YELLOW;
                        return false;
                    });

                    for (const r of matchingRisks) {
                        const periodSuffix = period.label ? `, ${period.label}` : '';
                        if (r.unknown) {
                            highRiskEvents.push({
                                source: 'FORECAST_ANALYSIS',
                                type: r.type,
                                category: r.category || getEventCategory({ type: r.type, details: r.detail }),
                                severity: 'Unknown (Não classificada)',
                                colorTier: 'UNKNOWN',
                                emoji: '❓',
                                affectedCities: [cityName],
                                forecastDate: dateStr,
                                timeframe: `Janela de 24h (${dateStr}${periodSuffix})`,
                                details: `${r.detail} em ${cityName}`,
                                triggerReason: `Resumo de previsão não reconhecido pelo vocabulário de análise para ${cityName} — revisar manualmente.`
                            });
                            continue;
                        }
                        const forecastEvent = {
                            source: 'FORECAST_ANALYSIS',
                            type: r.type,
                            category: r.category || getEventCategory({ type: r.type, details: r.detail }),
                            severity: r.severity === 'HIGH' ? 'HIGH (Red Equivalent)' : r.severity,
                            colorTier: r.severity === 'HIGH' ? 'RED' : (r.severity === 'MODERATE' ? 'ORANGE' : 'YELLOW'),
                            emoji: r.severity === 'HIGH' ? '🔴' : (r.severity === 'MODERATE' ? '🟠' : '🟡'),
                            affectedCities: [cityName],
                            forecastDate: dateStr,
                            timeframe: `Janela de 24h (${dateStr}${periodSuffix})`,
                            details: `${r.detail} em ${cityName}`,
                            triggerReason: `Métrica da previsão meteorológica para ${cityName}: ${r.detail}`
                        };
                        if (typeof r.severityScore === 'number') {
                            forecastSeverityScores.set(forecastEvent, r.severityScore);
                        }
                        highRiskEvents.push(forecastEvent);
                    }
                }
            }
        }
    }

    // Remover duplicatas idênticas, agregando períodos e mantendo o pico mais severo em FORECAST_ANALYSIS
    const uniqueEvents = new Map();
    for (const event of highRiskEvents) {
        const key = getRiskEventKey(event);
        const kept = uniqueEvents.get(key);
        if (!kept) {
            uniqueEvents.set(key, event);
            continue;
        }
        if (event.source === 'FORECAST_ANALYSIS') {
            const forecastDate = resolveForecastDate(kept) || resolveForecastDate(event);
            const periods = extractForecastPeriods([kept.timeframe, event.timeframe]);
            kept.timeframe = formatForecastTimeframe(forecastDate, periods, kept.timeframe);

            const keptScore = forecastSeverityScores.get(kept);
            const candidateScore = forecastSeverityScores.get(event);
            if (typeof candidateScore === 'number' && (keptScore === undefined || candidateScore > keptScore)) {
                kept.details = event.details;
                kept.triggerReason = event.triggerReason;
                forecastSeverityScores.set(kept, candidateScore);
            }
        }
    }

    return [...uniqueEvents.values()];
}

const FORECAST_PERIOD_ORDER = ['manhã', 'tarde', 'noite'];

/**
 * Resolves the DD/MM/YYYY forecast date for an event, preferring the explicit
 * `forecastDate` field and falling back to the date embedded in `timeframe`
 * for legacy `FORECAST_ANALYSIS` snapshots.
 *
 * @param {object} event - Normalized risk event.
 * @returns {string|null} Forecast date in DD/MM/YYYY format, or null when absent.
 */
function resolveForecastDate(event = {}) {
    if (event.forecastDate) return String(event.forecastDate).trim();
    if (event.source !== 'FORECAST_ANALYSIS') return null;
    const match = String(event.timeframe || '').match(/(\d{2}\/\d{2}\/\d{4})/);
    return match ? match[1] : null;
}

/**
 * Extracts unique forecast period labels (`manhã`, `tarde`, `noite`) from a
 * collection of timeframe strings, ordered chronologically.
 *
 * @param {Iterable<string>} timeframes - Raw timeframe strings.
 * @returns {Array<string>} Ordered unique period labels.
 */
function extractForecastPeriods(timeframes) {
    const found = new Set();
    for (const tf of timeframes) {
        const text = String(tf || '').toLowerCase();
        for (const period of FORECAST_PERIOD_ORDER) {
            if (text.includes(period)) found.add(period);
        }
    }
    return FORECAST_PERIOD_ORDER.filter(period => found.has(period));
}

/**
 * Formats a `FORECAST_ANALYSIS` timeframe string from a forecast date and
 * chronologically ordered period labels (`manhã`, `tarde`, `noite`).
 *
 * @param {string|null} forecastDate - Forecast date in DD/MM/YYYY format.
 * @param {Array<string>} periods - Chronologically ordered period labels.
 * @param {string} [fallback=''] - Fallback timeframe when `forecastDate` is unavailable.
 * @returns {string} Formatted timeframe string.
 */
function formatForecastTimeframe(forecastDate, periods, fallback = '') {
    if (!forecastDate) return fallback;
    return periods.length > 0
        ? `Janela de 24h (${forecastDate}, ${periods.join(', ')})`
        : `Janela de 24h (${forecastDate})`;
}

/**
 * Groups high-risk events that share the same source, hazard type, and severity
 * tier (plus `forecastDate` for `FORECAST_ANALYSIS` events), merging their
 * affected municipalities. This produces one compact card per type/severity/date
 * without mixing distinct forecast dates while preserving the original event
 * count for metrics.
 *
 * @param {Array<object>} events - Normalized risk events.
 * @returns {Array<object>} Aggregated events, sorted by severity descending and forecast date ascending.
 */
export function aggregateRiskEvents(events) {
    if (!Array.isArray(events) || events.length === 0) return [];

    const groups = new Map();
    for (const event of events) {
        const forecastDate = resolveForecastDate(event);
        const keyParts = [
            event.source || 'UNKNOWN',
            event.type,
            event.colorTier || event.severity
        ];
        if (forecastDate) keyParts.push(forecastDate);
        const key = keyParts.join('|');

        if (!groups.has(key)) {
            groups.set(key, {
                ...event,
                ...(forecastDate ? { forecastDate } : {}),
                affectedCities: [...(event.affectedCities || [])],
                _count: 1,
                _timeframes: new Set([event.timeframe]),
                _forecastDate: forecastDate,
            });
        } else {
            const grouped = groups.get(key);
            for (const city of event.affectedCities || []) {
                if (!grouped.affectedCities.includes(city)) grouped.affectedCities.push(city);
            }
            grouped._count += 1;
            grouped._timeframes.add(event.timeframe);
        }
    }

    return Array.from(groups.values())
        .map(grouped => {
            const cities = [...grouped.affectedCities].sort((a, b) => a.localeCompare(b, 'pt-BR'));
            const aggregated = grouped._count > 1;
            const forecastDate = grouped._forecastDate;
            let timeframe;
            if (grouped._timeframes.size === 1) {
                timeframe = [...grouped._timeframes][0];
            } else if (forecastDate) {
                const periods = extractForecastPeriods(grouped._timeframes);
                timeframe = formatForecastTimeframe(forecastDate, periods);
            } else {
                timeframe = `Próximas 24h (${grouped._count} ocorrências)`;
            }

            const cityCountLabel = cities.length === 1 ? '1 município' : `${cities.length} municípios`;
            const affectedSuffix = cities.length === 1 ? 'afetado' : 'afetados';
            const { _count, _timeframes, _forecastDate, ...rest } = grouped;
            return {
                ...rest,
                affectedCities: cities,
                timeframe,
                triggerReason: aggregated
                    ? (forecastDate
                        ? `${rest.type} detectado em ${cityCountLabel} em ${forecastDate} (${_count} ocorrências)`
                        : `${rest.type} detectado em ${cityCountLabel} (${_count} ocorrências na janela)`)
                    : rest.triggerReason,
                details: aggregated
                    ? (forecastDate
                        ? `${rest.type} (${forecastDate}) — ${cityCountLabel} ${affectedSuffix} (ex.: ${rest.details})`
                        : `${rest.type} — ${cityCountLabel} ${affectedSuffix} (ex.: ${rest.details})`)
                    : rest.details,
                aggregatedCount: _count,
            };
        })
        .sort((left, right) => {
            const severityDiff = (SEVERITY_LEVELS[right.colorTier] ?? 0) - (SEVERITY_LEVELS[left.colorTier] ?? 0);
            if (severityDiff !== 0) return severityDiff;
            const leftDate = parseForecastDate(left.forecastDate)?.getTime() ?? null;
            const rightDate = parseForecastDate(right.forecastDate)?.getTime() ?? null;
            if (leftDate !== null && rightDate !== null && leftDate !== rightDate) {
                return leftDate - rightDate;
            }
            return 0;
        });
}
