import { describe, it } from 'node:test';
import assert from 'node:assert';

// Keep unit tests hermetic: monitoring cycles persist snapshots, cycle logs,
// alerts, and unknown-source rows through the default database path, which
// must never be the developer's real database file.
process.env.DB_PATH = ':memory:';
import {
  ACTIVE_ALERT_KEYS_SETTING,
  parseMonitorConfig,
  parseForecastDate,
  evaluateHighRisksIn24hWindow,
  onHighRiskEventDetected,
  startMonitoringService,
  createAlertDispatcher,
  performRegionalRiskMonitoring
} from '../../src/monitoring/monitor_service.js';
import { analyzeForecastRisks, parseRadiusArg, getEventCategory, classifyInmetWarningCategory, getRiskEventKey } from '../../src/monitoring/risk_analyzer.js';
import { WeatherTelegramBot } from '../../src/bot/telegram_bot.js';
import { getSurroundingCities } from '../../src/clients/inmet_client.js';
import { Sqlite } from '../../src/helpers/database_driver.js';
import { getDatabase, saveSystemSetting, getSystemSetting } from '../../src/model/log_database.js';

describe('Shared Risk Analyzer Utilities', () => {
  it('parseRadiusArg uses CLI args or the default and ignores environment variables', () => {
    process.env.RADIUS_KM = '80';
    process.env.RADIUS = '90';

    try {
      // Radius is bound to the database; environment variables must be ignored.
      assert.strictEqual(parseRadiusArg(50), 50);
    } finally {
      delete process.env.RADIUS_KM;
      delete process.env.RADIUS;
    }
  });

  it('analyzeForecastRisks classifies frost, heatwave, low humidity and wind risks (forecast purely numeric, resumo is only detail)', () => {
    const benignForecast = { resumo: 'Tempestade com trovoadas com pancadas', temp_min: 15, temp_max: 25 };
    const benignRisks = analyzeForecastRisks(benignForecast);
    assert.strictEqual(benignRisks.length, 0, 'Resumo alone should not trigger — forecast is numeric only');

    const subZeroForecast = { resumo: 'Céu limpo com risco de congelamento', temp_min: -1, temp_max: 10 };
    const subZeroRisks = analyzeForecastRisks(subZeroForecast);
    assert.strictEqual(subZeroRisks.some(r => r.severity === 'HIGH' && r.type.includes('Frio Extremo')), true);

    const normalWinterFrost = { resumo: 'Céu limpo com geada', temp_min: 3, temp_max: 12 };
    const normalFrostRisks = analyzeForecastRisks(normalWinterFrost);
    assert.strictEqual(normalFrostRisks.some(r => r.severity === 'MODERATE' && r.type.includes('Geada')), true);

    const heatForecast = { resumo: 'Ensolarado', temp_min: 24, temp_max: 41 };
    const heatRisks = analyzeForecastRisks(heatForecast);
    assert.strictEqual(heatRisks.some(r => r.severity === 'HIGH' && r.type.includes('Calor')), true);

    const humidityForecast = { resumo: 'Seco', umidade_min: 10 };
    const humidityRisks = analyzeForecastRisks(humidityForecast);
    assert.strictEqual(humidityRisks.some(r => r.severity === 'HIGH' && r.type.includes('Umidade')), true);

    const windForecast = { resumo: 'Ventos severos', int_vento: 'Muito forte' };
    const windRisks = analyzeForecastRisks(windForecast);
    assert.strictEqual(windRisks.some(r => r.severity === 'HIGH' && r.type.includes('Vendaval')), true);

    const benignClouds = { resumo: 'Muitas nuvens', temp_min: 15, temp_max: 25 };
    assert.strictEqual(analyzeForecastRisks(benignClouds).length, 0, 'Muitas nuvens should be benign (no alert)');
    const chuvisco = { resumo: 'Encoberto com chuvisco', temp_min: 15, temp_max: 25 };
    assert.strictEqual(analyzeForecastRisks(chuvisco).length, 0, 'Encoberto com chuvisco should be benign/low, not HIGH');
  });
});

describe('Monitor Service Configuration, Dynamic Updates & Radius Verification', () => {
  it('parseMonitorConfig returns seeded database defaults without environment variables', () => {
    const origDbPath = process.env.DB_PATH;
    process.env.DB_PATH = ':memory:';
    Sqlite.close();

    try {
      // Fresh database is seeded by migration 002: 50 km / 15 minutes.
      const config = parseMonitorConfig();
      assert.strictEqual(config.radiusKm, 50);
      assert.strictEqual(config.intervalMs, 15 * 60 * 1000);
      assert.strictEqual(config.intervalMinutes, 15);
    } finally {
      Sqlite.close();
      if (origDbPath) process.env.DB_PATH = origDbPath;
      else delete process.env.DB_PATH;
    }
  });

  it('parseMonitorConfig ignores legacy environment variables in favor of database settings', () => {
    const origDbPath = process.env.DB_PATH;
    process.env.DB_PATH = ':memory:';
    Sqlite.close();
    process.env.RADIUS_KM = '75';
    process.env.MONITOR_INTERVAL_MINUTES = '10';
    process.env.INMET_MIN_SEVERITY = 'YELLOW';

    try {
      // Fresh database is seeded with defaults (migration 002): 50 km / 15 min / RED / ORANGE.
      // Radius and interval no longer read environment variables; severity tiers still do
      // but lose to database values.
      const config = parseMonitorConfig();
      assert.strictEqual(config.radiusKm, 50);
      assert.strictEqual(config.intervalMinutes, 15);
      assert.strictEqual(config.inmetMinSeverity, 'RED');
      assert.strictEqual(config.defesaCivilMinSeverity, 'ORANGE');
    } finally {
      Sqlite.close();
      delete process.env.RADIUS_KM;
      delete process.env.MONITOR_INTERVAL_MINUTES;
      delete process.env.INMET_MIN_SEVERITY;
      if (origDbPath) process.env.DB_PATH = origDbPath;
      else delete process.env.DB_PATH;
    }
  });

  it('parseMonitorConfig falls back to safe defaults when database keys are absent', () => {
    const origDbPath = process.env.DB_PATH;
    process.env.DB_PATH = ':memory:';
    Sqlite.close();
    const db = getDatabase();
    for (const key of ['radius_km', 'interval_minutes', 'inmet_min_severity', 'defesa_civil_min_severity']) {
      db.delete('system_settings', { key });
    }

    delete process.env.INMET_MIN_SEVERITY;
    delete process.env.DEFESA_CIVIL_MIN_SEVERITY;

    try {
      const config = parseMonitorConfig();
      assert.strictEqual(config.radiusKm, 50);
      assert.strictEqual(config.intervalMinutes, 15);
      assert.strictEqual(config.inmetMinSeverity, 'RED');
      assert.strictEqual(config.defesaCivilMinSeverity, 'ORANGE');
    } finally {
      Sqlite.close();
      delete process.env.INMET_MIN_SEVERITY;
      delete process.env.DEFESA_CIVIL_MIN_SEVERITY;
      if (origDbPath) process.env.DB_PATH = origDbPath;
      else delete process.env.DB_PATH;
    }
  });

  it('escalates unrecognized INMET colors and forecast summaries as UNKNOWN', async () => {
    const { evaluateHighRisksIn24hWindow, analyzeForecastRisks } = await import('../../src/monitoring/risk_analyzer.js');
    const originalDbPath = process.env.DB_PATH;
    process.env.DB_PATH = ':memory:';
    Sqlite.close();
    const now = new Date('2026-08-21T12:00:00Z');
    const start = '2026-08-21 13:00';
    const end = '2026-08-21 20:00';

    try {
      // 1. Warning with unrecognized color AND severity -> UNKNOWN tier, still delivered at RED threshold
      const events = evaluateHighRisksIn24hWindow({
        regionalWarnings: [{
          id_aviso: 'unknown-1',
          aviso_cor: '#ABCDEF',
          severidade: 'Observação Especial da Defesa',
          descricao: 'Fenômeno atmosférico atípico',
          inicio: start,
          fim: end,
          affectedRegionalCities: ['Charqueadas']
        }],
        inmetMinSeverity: 'RED',
        now
      });
      assert.strictEqual(events.length, 1);
      assert.strictEqual(events[0].colorTier, 'UNKNOWN');
      assert.match(events[0].triggerReason, /não reconhecida/);

      // 2. Unmatched forecast summary -> no longer UNKNOWN HIGH (forecast is numeric-only, resumo only logged)
      const unknownForecast = analyzeForecastRisks(
        { resumo: 'Nebulosidade variável com ventania costeira' },
        { city: 'Charqueadas', dateStr: '21/08/2026', periodKey: 'manha' }
      );
      assert.strictEqual(unknownForecast.length, 0, 'Forecast resumo alone should not trigger — purely numeric');

      const unknownEvents = evaluateHighRisksIn24hWindow({
        regionalForecasts: [{
          name: 'Charqueadas',
          ibgeCode: '4305355',
          forecast: { '21/08/2026': { manha: { resumo: 'Nebulosidade variável com ventania costeira' } } }
        }],
        inmetMinSeverity: 'RED',
        now
      });
      assert.strictEqual(unknownEvents.length, 0, 'Non-numeric resumo should not generate UNKNOWN event — only logged');

      // 3. Benign unmatched summary is a known no-worry signal: discarded entirely
      const benignForecast = analyzeForecastRisks({ resumo: 'Sol com muitas nuvens' });
      assert.strictEqual(benignForecast.length, 0);

      const benignEvents = evaluateHighRisksIn24hWindow({
        regionalForecasts: [{
          name: 'Charqueadas',
          ibgeCode: '4305355',
          forecast: { '21/08/2026': { manha: { resumo: 'Sol com muitas nuvens' } } }
        }],
        inmetMinSeverity: 'RED',
        now
      });
      assert.strictEqual(benignEvents.length, 0);

      // 4. Only genuinely unknown signals are registered for future analysis
      const { getDatabase } = await import('../../src/model/log_database.js');
      const rows = getDatabase().find('unknown_alert_sources');
      const texts = rows.map(row => row.raw_text).join(' | ');
      const severities = rows.map(row => row.raw_severity).join(' | ');
      assert.match(texts, /Fenômeno atmosférico atípico/);
      assert.match(severities, /Observação Especial da Defesa/);
      assert.match(rows.map(r => r.raw_color).join(' | '), /#ABCDEF/);
      assert.match(texts, /Nebulosidade variável/);
      assert.doesNotMatch(texts, /Sol com muitas nuvens/);
    } finally {
      Sqlite.close();
      if (originalDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalDbPath;
    }
  });

  it('getSurroundingCities strictly filters tracked cities by radius (25km vs 50km vs 75km vs 100km)', async () => {
    const cities25 = await getSurroundingCities(25);
    const cities50 = await getSurroundingCities(50);
    const cities75 = await getSurroundingCities(75);
    const cities100 = await getSurroundingCities(100);

    assert.strictEqual(cities25.length, 6, '25km ring must contain exactly 6 cities');
    assert.strictEqual(cities50.length, 20, '50km ring must contain exactly 20 cities');
    assert.strictEqual(cities75.length, 31, '75km ring must contain exactly 31 cities');
    assert.strictEqual(cities100.length, 38, '100km ring must contain exactly 38 cities');

    // Verify distance invariant
    assert.ok(cities25.every(c => c.distKm <= 25));
    assert.ok(cities50.every(c => c.distKm <= 50));
    assert.ok(cities75.every(c => c.distKm <= 75));
    assert.ok(cities100.every(c => c.distKm <= 100));

    // Verify Charqueadas is always center in every ring
    assert.ok(cities25.some(c => c.name === 'Charqueadas' && c.distKm === 0));
  });

  it('classifies every mapped event type into its alert category', () => {
    const cases = [
      [{ type: 'Tempestade Severa / Temporal Extremo' }, 'chuva'],
      [{ type: 'Chuva / Instabilidade' }, 'chuva'],
      [{ type: 'Frio Extremo / Risco de Congelamento' }, 'temperatura'],
      [{ type: 'Geada / Frio Típico de Inverno', details: 'Temp. Mínima: 3°C' }, 'temperatura'],
      [{ type: 'Aviso de Baixa Temperatura' }, 'temperatura'],
      [{ type: 'Onda de Calor Extrema / Risco à Saúde' }, 'temperatura'],
      [{ type: 'Calor Intenso' }, 'temperatura'],
      [{ type: 'Emergência de Baixa Umidade do Ar' }, 'umidade'],
      [{ type: 'Aviso de Baixa Umidade Relativa do Ar' }, 'umidade'],
      [{ type: 'Vendaval / Rajadas Destrutivas de Vento' }, 'vento'],
      [{ type: 'Ventos Fortes / Rajadas de Vento' }, 'vento'],
      [{ type: 'Chuva Torrencial Extrema (Telemetria)', source: 'DEFESA_CIVIL_RS' }, 'chuva'],
      [{ type: 'Chuva Intensa / Risco de Alagamento (Telemetria)', source: 'DEFESA_CIVIL_RS' }, 'chuva'],
      [{ type: 'Vendaval / Rajada Extrema (Telemetria)', source: 'DEFESA_CIVIL_RS' }, 'vento'],
      [{ type: 'Vendaval / Rajadas Fortes (Telemetria)', source: 'DEFESA_CIVIL_RS' }, 'vento'],
      [{ type: 'Elevação Crítica do Rio Jacuí (Telemetria)', source: 'DEFESA_CIVIL_RS' }, 'rio'],
      [{ type: 'Elevação do Rio Lago Guaíba (Telemetria)', source: 'DEFESA_CIVIL_RS' }, 'rio'],
      // INMET passthrough warnings are classified by their description
      [{ type: 'Possibilidade de Chuva Intensa com Vendavais' }, 'chuva'],
      [{ type: 'Aviso de Onda de Calor' }, 'temperatura'],
    ];
    for (const [event, expected] of cases) {
      assert.strictEqual(getEventCategory(event), expected, `category for ${event.type}`);
    }
  });

  it('never classifies INMET road boilerplate as river level (rodoviario false positive)', () => {
    // Regression 2026-09-21: "transporte rodoviario" (INMET Tempestade boilerplate)
    // matched \\brio\\b because JS \\b splits on accented a, mislabeling
    // Tempestade as "Nivel dos Rios".
    const tempestade = {
      type: 'Tempestade',
      details: 'Chuva superior a 60 mm/h ou maior que 100 mm/dia, ventos superiores a 100 km/h, e queda de granizo. Grande risco de danos em edificacoes, corte de energia eletrica, estragos em plantacoes, queda de arvores, alagamentos e transtornos no transporte rodoviario.',
      triggerReason: 'INMET (Grande Perigo) ativo na regiao.'
    };
    assert.notStrictEqual(getEventCategory(tempestade), 'rio');
    assert.strictEqual(getEventCategory({ type: 'x', details: 'transporte rodoviario' }), 'chuva');
    // Legitimate river texts still classify as rio after diacritic stripping.
    assert.strictEqual(getEventCategory({ type: 'Elevacao Critica do Rio Jacui (Telemetria)' }), 'rio');
    assert.strictEqual(getEventCategory({ type: 'x', details: 'nivel do rio em 4.7m' }), 'rio');
  });

  it('prefers the explicit producer category over free-text keyword matching', () => {
    // Sturdy classification: producers attach `category`; text is fallback only.
    assert.strictEqual(getEventCategory({ category: 'rio', type: 'Tempestade', details: 'chuva e ventos' }), 'rio');
    assert.strictEqual(getEventCategory({ category: 'chuva', type: 'Elevação Crítica', details: 'nível do rio em 4.7m' }), 'chuva');
    assert.strictEqual(getEventCategory({ category: 'vento', type: 'Qualquer coisa', details: 'chuva forte' }), 'vento');
    assert.strictEqual(getEventCategory({ category: 'INVALID', type: 'Vendaval / Rajadas Destrutivas de Vento' }), 'vento');
  });

  it('classifies INMET warnings from controlled descricao/tipo, never boilerplate details', () => {
    // 'transporte rodoviário' + 'ventos' boilerplate in detalhes/riscos must not sway the result.
    assert.strictEqual(classifyInmetWarningCategory({ descricao: 'Tempestade', tipo: 'Tempestade' }), 'chuva');
    assert.strictEqual(classifyInmetWarningCategory({ descricao: 'Tempestade', tipo: null }), 'chuva');
    assert.strictEqual(classifyInmetWarningCategory({ tipo: 'Vendaval' }), 'vento');
    assert.strictEqual(classifyInmetWarningCategory({ tipo: 'Onda de Calor' }), 'temperatura');
    assert.strictEqual(classifyInmetWarningCategory({ tipo: 'Geada' }), 'temperatura');
    assert.strictEqual(classifyInmetWarningCategory({ tipo: 'Baixa Umidade' }), 'umidade');
    assert.strictEqual(classifyInmetWarningCategory({ tipo: 'Chuvas Intensas' }), 'chuva');
    assert.strictEqual(classifyInmetWarningCategory({ descricao: 'Possibilidade de Chuva Intensa com Vendavais' }), 'chuva');
    assert.strictEqual(classifyInmetWarningCategory({}), 'chuva');
  });

  it('attaches explicit INMET chuva category even when details mention roads and wind', () => {
    const events = evaluateHighRisksIn24hWindow({
      regionalWarnings: [{
        aviso_cor: '#FF0000',
        severidade: 'Grande Perigo',
        descricao: 'Tempestade',
        tipo: 'Tempestade',
        riscos: ['Chuva superior a 60 mm/h', 'ventos superiores a 100 km/h', 'transtornos no transporte rodoviário'],
        affectedRegionalCities: ['Charqueadas']
      }],
      regionalForecasts: [],
      defesaCivilTelemetry: []
    });
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].category, 'chuva');
    assert.strictEqual(getEventCategory(events[0]), 'chuva');
  });

  it('propagates forecast producer categories onto events', () => {
    const risks = analyzeForecastRisks({ temp_min: -2, resumo: 'Frio' });
    assert.ok(risks.length > 0 && risks.every(r => r.category === 'temperatura'));
    assert.strictEqual(analyzeForecastRisks({ umidade_min: 10, resumo: 'Seco' })[0].category, 'umidade');
    assert.strictEqual(analyzeForecastRisks({ int_vento: 'Ventos muito forte', resumo: 'Vento' })[0].category, 'vento');
  });

  it('startMonitoringService dynamically updates radius, interval timer, and independent threat levels at runtime', () => {
    const monitor = startMonitoringService({
      radiusKm: 50,
      intervalMs: 15 * 60 * 1000,
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'ORANGE',
      registerSignalHandlers: false
    });

    try {
      const initialConfig = monitor.getConfig();
      assert.strictEqual(initialConfig.radiusKm, 50);
      assert.strictEqual(initialConfig.intervalMinutes, 15);
      assert.strictEqual(initialConfig.intervalMs, 900000);
      assert.strictEqual(initialConfig.inmetMinSeverity, 'RED');
      assert.strictEqual(initialConfig.defesaCivilMinSeverity, 'ORANGE');

      // Change interval to 5 min -> timer rescheduled to 300,000 ms
      const updatedInterval = monitor.updateConfig({ intervalMinutes: 5 });
      assert.strictEqual(updatedInterval.intervalMinutes, 5);
      assert.strictEqual(updatedInterval.intervalMs, 300000);

      // Change radius to 100 km -> tracked radius expanded
      const updatedRadius = monitor.updateConfig({ radiusKm: 100 });
      assert.strictEqual(updatedRadius.radiusKm, 100);

      // Change independent threat levels
      const updatedLevels = monitor.updateConfig({
        inmetMinSeverity: 'ORANGE',
        defesaCivilMinSeverity: 'RED'
      });
      assert.strictEqual(updatedLevels.inmetMinSeverity, 'ORANGE');
      assert.strictEqual(updatedLevels.defesaCivilMinSeverity, 'RED');

      const finalConfig = monitor.getConfig();
      assert.strictEqual(finalConfig.radiusKm, 100);
      assert.strictEqual(finalConfig.intervalMinutes, 5);
      assert.strictEqual(finalConfig.inmetMinSeverity, 'ORANGE');
      assert.strictEqual(finalConfig.defesaCivilMinSeverity, 'RED');
    } finally {
      monitor.stop();
    }
  });

  it('parseForecastDate parses DD/MM/YYYY dates into valid Date objects', () => {
    const d = parseForecastDate('15/08/2026');
    assert.ok(d instanceof Date);
    assert.strictEqual(d.getFullYear(), 2026);
    assert.strictEqual(d.getMonth(), 7); // Mês base 0 (Agosto = 7)
    assert.strictEqual(d.getDate(), 15);
  });

  it('parseForecastDate returns null for invalid formats', () => {
    assert.strictEqual(parseForecastDate(null), null);
    assert.strictEqual(parseForecastDate('invalid'), null);
    assert.strictEqual(parseForecastDate('2026-08-15'), null);
  });
});

describe('24-Hour Window High-Risk Evaluation', () => {
  it('detects high-risk INMET official warnings overlapping 24h window', () => {
    const now = new Date('2026-08-15T10:00:00Z');
    const regionalWarnings = [
      {
        aviso_cor: '#FF0000',
        severidade: 'Grande Perigo',
        descricao: 'Tempestade Severa com Ventos Extremos',
        inicio: '15/08/2026 08:00',
        fim: '15/08/2026 22:00',
        affectedRegionalCities: ['Charqueadas', 'São Jerônimo'],
        riscos: ['Queda de árvores', 'Alagamentos']
      },
      {
        aviso_cor: '#FFFE00',
        severidade: 'Perigo Potencial',
        descricao: 'Chuva Fraca',
        inicio: '15/08/2026 08:00',
        fim: '15/08/2026 22:00',
        affectedRegionalCities: ['Taquari']
      }
    ];

    const highRisks = evaluateHighRisksIn24hWindow({
      regionalWarnings,
      regionalForecasts: [],
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'ORANGE',
      now
    });

    assert.strictEqual(highRisks.length, 1);
    assert.strictEqual(highRisks[0].source, 'INMET_OFFICIAL_WARNING');
    assert.strictEqual(highRisks[0].type, 'Tempestade Severa com Ventos Extremos');
    assert.strictEqual(highRisks[0].severity, 'Grande Perigo');
    assert.ok(highRisks[0].triggerReason.includes('INMET'));
    assert.deepStrictEqual(highRisks[0].affectedCities, ['Charqueadas', 'São Jerônimo']);
  });

  it('treats the observed INMET red variant #F80703 as RED tier', () => {
    const now = new Date('2026-09-09T10:00:00Z');
    const highRisks = evaluateHighRisksIn24hWindow({
      regionalWarnings: [
        {
          aviso_cor: '#F80703',
          severidade: 'Severa',
          descricao: 'Tempestade',
          inicio: '10/09/2026 00:01',
          fim: '10/09/2026 23:59',
          affectedRegionalCities: ['Charqueadas'],
          riscos: ['Chuva superior a 60 mm/h']
        }
      ],
      regionalForecasts: [],
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'OFF',
      now
    });

    assert.strictEqual(highRisks.length, 1);
    assert.strictEqual(highRisks[0].colorTier, 'RED');
  });

  it('detects high-risk forecast conditions (extreme cold, extreme heat) within 24h window (forecast numeric-only)', () => {
    const now = new Date(2026, 7, 15, 10, 0, 0); // 15 de Agosto de 2026
    const regionalForecasts = [
      {
        name: 'Charqueadas',
        forecast: {
          '15/08/2026': {
            temp_min: -1,
            temp_max: 18,
            resumo: 'Tempestade com pancadas de chuva fortes',
            umidade_min: 50
          }
        }
      },
      {
        name: 'São Jerônimo',
        forecast: {
          '15/08/2026': {
            temp_min: 24,
            temp_max: 42,
            resumo: 'Ensolarado com calor extremo',
            umidade_min: 10
          }
        }
      }
    ];

    const highRisks = evaluateHighRisksIn24hWindow({
      regionalWarnings: [],
      regionalForecasts,
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'ORANGE',
      now
    });

    assert.ok(highRisks.length >= 2, 'Should detect sub-zero cold and extreme heatwave (forecast numeric-only, storm resumo ignored)');
    const frostEvent = highRisks.find(e => e.type.includes('Frio Extremo'));
    assert.ok(frostEvent, 'Must detect sub-zero severe cold (temp_min <= 0°C)');
    assert.strictEqual(frostEvent.affectedCities[0], 'Charqueadas');

    const heatEvent = highRisks.find(e => e.type.includes('Calor'));
    assert.ok(heatEvent, 'Must detect extreme heatwave (temp_max >= 40°C)');
  });

  it('invokes onHighRiskEventDetected callback without errors', () => {
    const dummyEvents = [
      {
        source: 'TEST',
        type: 'Alerta de Teste',
        severity: 'HIGH',
        emoji: '🚨',
        affectedCities: ['Charqueadas'],
        timeframe: 'Próximas 24h',
        details: 'Teste de disparo de alerta'
      }
    ];

    assert.doesNotThrow(() => {
      onHighRiskEventDetected(dummyEvents);
    });
  });

  it('ignores INMET warnings outside the next 24-hour window', () => {
    const events = evaluateHighRisksIn24hWindow({
      now: new Date('2026-08-21T12:00:00Z'),
      regionalWarnings: [
        {
          id_aviso: 'expired-warning',
          aviso_cor: '#FF0000',
          severidade: 'Grande Perigo',
          descricao: 'Tempestade encerrada',
          inicio: '2026-08-20 00:00',
          fim: '2026-08-20 23:59',
          affectedRegionalCities: ['Charqueadas']
        },
        {
          id_aviso: 'future-warning',
          aviso_cor: '#FF0000',
          severidade: 'Grande Perigo',
          descricao: 'Tempestade futura',
          inicio: '2026-08-23 00:00',
          fim: '2026-08-23 23:59',
          affectedRegionalCities: ['Charqueadas']
        }
      ]
    });

    assert.deepStrictEqual(events, []);
  });

  it('evaluates morning, afternoon, and night forecast periods independently', () => {
    const events = evaluateHighRisksIn24hWindow({
      now: new Date('2026-08-21T10:00:00Z'),
      regionalForecasts: [{
        name: 'Charqueadas',
        forecast: {
          '21/08/2026': {
            manha: { resumo: 'Céu limpo', temp_min: 15, temp_max: 25 },
            tarde: { resumo: 'Céu limpo', temp_min: -1, temp_max: 25 },
            noite: { resumo: 'Céu limpo', temp_min: 15, temp_max: 22 }
          }
        }
      }]
    });

    assert.strictEqual(events.length, 1);
    assert.match(events[0].timeframe, /tarde/);
  });

  it('keeps distinct INMET warnings with the same type and city', () => {
    const events = evaluateHighRisksIn24hWindow({
      now: new Date('2026-08-21T10:00:00Z'),
      regionalWarnings: [
        {
          id_aviso: 'warning-a',
          aviso_cor: '#FF0000',
          severidade: 'Grande Perigo',
          descricao: 'Tempestade',
          inicio: '2026-08-21 10:00',
          fim: '2026-08-21 12:00',
          riscos: ['Alagamento'],
          affectedRegionalCities: ['Charqueadas']
        },
        {
          id_aviso: 'warning-b',
          aviso_cor: '#FF0000',
          severidade: 'Grande Perigo',
          descricao: 'Tempestade',
          inicio: '2026-08-21 18:00',
          fim: '2026-08-21 23:00',
          riscos: ['Granizo'],
          affectedRegionalCities: ['Charqueadas']
        }
      ]
    });

    assert.strictEqual(events.length, 2);
    assert.deepStrictEqual(events.map(event => event.details), ['Alagamento', 'Granizo']);
  });
});

describe('Alert dispatch state', () => {
  // Dispatch state is now persisted (bug fix: a container restart used to
  // re-broadcast every still-active alert). Each test therefore starts from a
  // clean persisted key set, exactly like a fresh production database.
  const resetDispatchedState = () => saveSystemSetting(ACTIVE_ALERT_KEYS_SETTING, '[]');
  const readPersistedKeys = () => JSON.parse(getSystemSetting(ACTIVE_ALERT_KEYS_SETTING, '[]'));
  const makeActiveEvent = () => ({
    source: 'INMET_OFFICIAL_WARNING',
    eventId: 'warning-1',
    type: 'Tempestade',
    affectedCities: ['Charqueadas'],
    timeframe: '21/08/2026 10:00 -> 12:00'
  });

  it('sends an active event once and sends it again after it clears', async () => {
    resetDispatchedState();
    const deliveries = [];
    const dispatch = createAlertDispatcher(async events => {
      deliveries.push(events);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });
    const event = makeActiveEvent();

    await dispatch([event], { dataComplete: true });
    await dispatch([event], { dataComplete: true });
    await dispatch([], { dataComplete: true });
    await dispatch([event], { dataComplete: true });

    assert.strictEqual(deliveries.length, 2);
  });

  it('does not clear active alert state when source data is incomplete', async () => {
    resetDispatchedState();
    const deliveries = [];
    const dispatch = createAlertDispatcher(async events => {
      deliveries.push(events);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });
    const event = makeActiveEvent();

    await dispatch([event], { dataComplete: true });
    await dispatch([], { dataComplete: false });
    await dispatch([event], { dataComplete: true });

    assert.strictEqual(deliveries.length, 1);
  });

  it('does not re-broadcast an active event after a process restart', async () => {
    resetDispatchedState();
    const event = makeActiveEvent();

    const beforeRestart = [];
    const dispatcher = createAlertDispatcher(async events => {
      beforeRestart.push(events);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });
    await dispatcher([event], { dataComplete: true });

    // The dispatched key set must outlive the dispatcher (i.e. the process).
    assert.deepStrictEqual(readPersistedKeys().length, 1, 'dispatched keys must be persisted');

    const afterRestart = [];
    const restarted = createAlertDispatcher(async events => {
      afterRestart.push(events);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });
    await restarted([event], { dataComplete: true });

    assert.strictEqual(beforeRestart.length, 1, 'the first cycle must deliver');
    assert.strictEqual(afterRestart.length, 0, 'a restart must not re-send an already delivered alert');
  });

  it('persists delivered keys on incomplete cycles and only clears them after a complete cycle', async () => {
    resetDispatchedState();
    const event = makeActiveEvent();
    const eventKey = getRiskEventKey(event);

    const failing = createAlertDispatcher(async () => ({ sent: [], failed: [{ chatId: '123' }] }));
    await failing([event], { dataComplete: false });
    assert.deepStrictEqual(readPersistedKeys(), [], 'failed delivery must not be recorded as dispatched');

    const working = createAlertDispatcher(async () => ({ sent: [{ chatId: '123', chunks: 1 }], failed: [] }));
    await working([event], { dataComplete: false });
    assert.deepStrictEqual(
      readPersistedKeys(),
      [eventKey],
      'a delivered event must be persisted even when the cycle is incomplete'
    );

    // A restart plus another incomplete cycle must keep suppressing it.
    const restarted = createAlertDispatcher(async () => {
      throw new Error('an already delivered event must not be re-sent');
    });
    await restarted([event], { dataComplete: false });

    // A complete cycle with the event still active keeps it suppressed.
    await working([event], { dataComplete: true });
    assert.strictEqual(readPersistedKeys().length, 1);

    // A complete cycle without the event clears it, so it can alert again.
    await working([], { dataComplete: true });
    assert.deepStrictEqual(readPersistedKeys(), []);
  });
});

describe('Forecast alert deduplication key and lifecycle', () => {
  const resetDispatchedState = () => saveSystemSetting(ACTIVE_ALERT_KEYS_SETTING, '[]');
  const readPersistedKeys = () => JSON.parse(getSystemSetting(ACTIVE_ALERT_KEYS_SETTING, '[]'));

  it('dedupes same city and date across morning, afternoon, and night into one key and one delivered event', async () => {
    resetDispatchedState();
    const now = new Date('2026-12-24T09:00:00Z'); // 06:00 BRT
    const events = evaluateHighRisksIn24hWindow({
      now,
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'OFF',
      regionalForecasts: [{
        name: 'Charqueadas',
        forecast: {
          '24/12/2026': {
            manha: { resumo: 'Ensolarado', temp_min: 24, temp_max: 41 },
            tarde: { resumo: 'Ensolarado', temp_min: 25, temp_max: 42 },
            noite: { resumo: 'Quente', temp_min: 26, temp_max: 40 }
          }
        }
      }]
    });

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].forecastDate, '24/12/2026');
    assert.strictEqual(events[0].timeframe, 'Janela de 24h (24/12/2026, manhã, tarde, noite)');
    assert.match(events[0].details, /42°C/);
    assert.match(events[0].triggerReason, /42°C/);
    assert.strictEqual(
      getRiskEventKey(events[0]),
      'FORECAST_ANALYSIS|Onda de Calor Extrema / Risco à Saúde|Charqueadas|24/12/2026|RED'
    );

    const keyManha = getRiskEventKey({
      source: 'FORECAST_ANALYSIS',
      type: 'Onda de Calor Extrema / Risco à Saúde',
      affectedCities: ['Charqueadas'],
      forecastDate: '24/12/2026',
      colorTier: 'RED',
      timeframe: 'Janela de 24h (24/12/2026, manhã)'
    });
    const keyTarde = getRiskEventKey({
      source: 'FORECAST_ANALYSIS',
      type: 'Onda de Calor Extrema / Risco à Saúde',
      affectedCities: ['Charqueadas'],
      forecastDate: '24/12/2026',
      colorTier: 'RED',
      timeframe: 'Janela de 24h (24/12/2026, tarde)'
    });
    const keyNoite = getRiskEventKey({
      source: 'FORECAST_ANALYSIS',
      type: 'Onda de Calor Extrema / Risco à Saúde',
      affectedCities: ['Charqueadas'],
      forecastDate: '24/12/2026',
      colorTier: 'RED',
      timeframe: 'Janela de 24h (24/12/2026, noite)'
    });
    assert.strictEqual(keyManha, keyTarde);
    assert.strictEqual(keyTarde, keyNoite);

    const deliveries = [];
    const dispatch = createAlertDispatcher(async batch => {
      deliveries.push(batch);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });
    const result = await dispatch(events, { dataComplete: true });
    assert.strictEqual(result.deliveredEvents.length, 1);
    assert.strictEqual(deliveries.length, 1);
  });

  it('merges all three periods and keeps the peak value in rendered formatHighRiskAlert for a single city', () => {
    const now = new Date('2026-12-24T09:00:00Z'); // 06:00 BRT
    const events = evaluateHighRisksIn24hWindow({
      now,
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'OFF',
      regionalForecasts: [{
        name: 'Charqueadas',
        forecast: {
          '24/12/2026': {
            manha: { resumo: 'Ensolarado', temp_min: 24, temp_max: 40 },
            tarde: { resumo: 'Ensolarado', temp_min: 26, temp_max: 43 },
            noite: { resumo: 'Quente', temp_min: 25, temp_max: 41 }
          }
        }
      }]
    });

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].timeframe, 'Janela de 24h (24/12/2026, manhã, tarde, noite)');
    assert.match(events[0].details, /43°C/);

    const rendered = WeatherTelegramBot.formatHighRiskAlert(events, now);
    assert.match(rendered, /Janela: Janela de 24h \(24\/12\/2026, manhã, tarde, noite\)/);
    assert.match(rendered, /43°C/);
  });

  it('keeps distinct keys and delivers both when the same city has alerts on different dates', async () => {
    resetDispatchedState();
    const now = new Date('2026-12-24T15:00:00Z'); // 12:00 BRT -> 24h window covers 24/12 and 25/12 morning
    const events = evaluateHighRisksIn24hWindow({
      now,
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'OFF',
      regionalForecasts: [{
        name: 'Charqueadas',
        forecast: {
          '24/12/2026': { tarde: { resumo: 'Ensolarado', temp_min: 25, temp_max: 41 } },
          '25/12/2026': { manha: { resumo: 'Ensolarado', temp_min: 24, temp_max: 40 } }
        }
      }]
    });

    assert.strictEqual(events.length, 2);
    assert.deepStrictEqual(events.map(e => e.forecastDate), ['24/12/2026', '25/12/2026']);
    assert.notStrictEqual(getRiskEventKey(events[0]), getRiskEventKey(events[1]));

    const deliveries = [];
    const dispatch = createAlertDispatcher(async batch => {
      deliveries.push(batch);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });
    const result = await dispatch(events, { dataComplete: true });
    assert.strictEqual(result.deliveredEvents.length, 2);
    assert.strictEqual(deliveries.length, 1);
  });

  it('delivers distinct cities on the same date, including cities entering on a later cycle', async () => {
    resetDispatchedState();
    const now = new Date('2026-12-24T12:00:00Z');
    const cycle1 = evaluateHighRisksIn24hWindow({
      now,
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'OFF',
      regionalForecasts: [
        { name: 'Charqueadas', forecast: { '24/12/2026': { tarde: { temp_max: 41 } } } },
        { name: 'Triunfo', forecast: { '24/12/2026': { tarde: { temp_max: 40 } } } }
      ]
    });
    assert.strictEqual(cycle1.length, 2);
    assert.notStrictEqual(getRiskEventKey(cycle1[0]), getRiskEventKey(cycle1[1]));

    const deliveries = [];
    const dispatch = createAlertDispatcher(async batch => {
      deliveries.push(batch);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });
    await dispatch(cycle1, { dataComplete: true });
    assert.strictEqual(deliveries[0].length, 2);

    // Later cycle adds a third city on the same date; only the new city is delivered.
    const cycle2 = evaluateHighRisksIn24hWindow({
      now,
      inmetMinSeverity: 'RED',
      defesaCivilMinSeverity: 'OFF',
      regionalForecasts: [
        { name: 'Charqueadas', forecast: { '24/12/2026': { noite: { temp_max: 41 } } } },
        { name: 'Triunfo', forecast: { '24/12/2026': { noite: { temp_max: 40 } } } },
        { name: 'São Jerônimo', forecast: { '24/12/2026': { noite: { temp_max: 41 } } } }
      ]
    });
    const result2 = await dispatch(cycle2, { dataComplete: true });
    assert.strictEqual(result2.deliveredEvents.length, 1);
    assert.deepStrictEqual(result2.deliveredEvents[0].affectedCities, ['São Jerônimo']);
  });

  it('uses distinct keys for MODERATE and HIGH on the same city/date so escalation is delivered', async () => {
    resetDispatchedState();
    const moderateKey = getRiskEventKey({
      source: 'FORECAST_ANALYSIS',
      type: 'Evento Severo',
      affectedCities: ['Charqueadas'],
      forecastDate: '24/12/2026',
      colorTier: 'ORANGE',
      timeframe: 'Janela de 24h (24/12/2026, manhã)'
    });
    const highKey = getRiskEventKey({
      source: 'FORECAST_ANALYSIS',
      type: 'Evento Severo',
      affectedCities: ['Charqueadas'],
      forecastDate: '24/12/2026',
      colorTier: 'RED',
      timeframe: 'Janela de 24h (24/12/2026, tarde)'
    });
    assert.notStrictEqual(moderateKey, highKey);

    const now = new Date('2026-12-24T09:00:00Z');
    const events = evaluateHighRisksIn24hWindow({
      now,
      inmetMinSeverity: 'ORANGE',
      defesaCivilMinSeverity: 'OFF',
      regionalForecasts: [{
        name: 'Charqueadas',
        forecast: {
          '24/12/2026': {
            manha: { resumo: 'Quente', temp_max: 36 },
            tarde: { resumo: 'Muito quente', temp_max: 41 }
          }
        }
      }]
    });
    assert.strictEqual(events.length, 2);
    assert.deepStrictEqual(events.map(e => e.colorTier), ['ORANGE', 'RED']);

    const deliveries = [];
    const dispatch = createAlertDispatcher(async batch => {
      deliveries.push(batch);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });
    await dispatch([events[0]], { dataComplete: true });
    const escalated = await dispatch(events, { dataComplete: true });
    assert.strictEqual(escalated.deliveredEvents.length, 1);
    assert.strictEqual(escalated.deliveredEvents[0].colorTier, 'RED');
  });

  it('suppresses same-date period transitions, delivers next date, and re-alerts after a complete clear', async () => {
    resetDispatchedState();
    const deliveries = [];
    const dispatch = createAlertDispatcher(async batch => {
      deliveries.push(batch);
      return { sent: [{ chatId: '123', chunks: 1 }], failed: [] };
    });

    const heat24Manha = {
      source: 'FORECAST_ANALYSIS',
      type: 'Onda de Calor Extrema / Risco à Saúde',
      colorTier: 'RED',
      affectedCities: ['Charqueadas'],
      forecastDate: '24/12/2026',
      timeframe: 'Janela de 24h (24/12/2026, manhã)'
    };
    const heat24Tarde = {
      ...heat24Manha,
      timeframe: 'Janela de 24h (24/12/2026, tarde)'
    };
    const heat25Manha = {
      ...heat24Manha,
      forecastDate: '25/12/2026',
      timeframe: 'Janela de 24h (25/12/2026, manhã)'
    };

    // 1. Deliver 24/12 morning
    const r1 = await dispatch([heat24Manha], { dataComplete: true });
    assert.strictEqual(r1.deliveredEvents.length, 1);

    // 2. Next cycle only has 24/12 afternoon -> suppressed
    const r2 = await dispatch([heat24Tarde], { dataComplete: true });
    assert.strictEqual(r2.deliveredEvents.length, 0);
    assert.strictEqual(r2.suppressedCount, 1);

    // 3. Cycle with 25/12 -> delivered
    const r3 = await dispatch([heat24Tarde, heat25Manha], { dataComplete: true });
    assert.strictEqual(r3.deliveredEvents.length, 1);
    assert.strictEqual(r3.deliveredEvents[0].forecastDate, '25/12/2026');

    // 4. Incomplete cycle without X must NOT clear persisted keys
    await dispatch([], { dataComplete: false });
    assert.strictEqual(readPersistedKeys().length, 2);

    // 5. Complete cycle without X clears keys
    await dispatch([], { dataComplete: true });
    assert.deepStrictEqual(readPersistedKeys(), []);

    // 6. X returning on 24/12 re-alerts
    const r6 = await dispatch([heat24Manha], { dataComplete: true });
    assert.strictEqual(r6.deliveredEvents.length, 1);
    assert.strictEqual(deliveries.length, 3);
  });

  it('preserves provider eventId keys (INMET/DC) and legacy fallback keys without forecastDate', () => {
    assert.strictEqual(
      getRiskEventKey({ source: 'INMET_OFFICIAL_WARNING', eventId: '28224', type: 'Tempestade', affectedCities: ['Charqueadas'] }),
      'INMET_OFFICIAL_WARNING|28224'
    );
    assert.strictEqual(
      getRiskEventKey({ source: 'DEFESA_CIVIL_RS', eventId: 'DCRS-00032|rio|RED', type: 'Elevação', affectedCities: ['Charqueadas'] }),
      'DEFESA_CIVIL_RS|DCRS-00032|rio|RED'
    );
    assert.strictEqual(
      getRiskEventKey({ source: 'FORECAST_ANALYSIS', type: 'Calor', affectedCities: ['Charqueadas'], timeframe: 'Janela de 24h (24/12/2026, tarde)' }),
      'FORECAST_ANALYSIS|Calor|Charqueadas|Janela de 24h (24/12/2026, tarde)'
    );
  });
});

describe('Monitoring data quality', () => {
  // Shared fixture: no INMET warnings, no usable forecast payload, and one
  // station simultaneously over the orange rain rule and the red river rule —
  // exactly two high-risk events, enough to exercise category filtering and
  // dispatcher bookkeeping.
  const fetchAlertingTelemetry = async url => {
    if (String(url).includes('/avisos/ativos')) return { ok: true, status: 200, json: async () => [] };
    if (String(url).includes('/previsao/')) return { ok: true, status: 200, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          tags_data: {
            qualle_meteorologia: [{
              codigo: 'DCRS-00032',
              data: {
                chuva: { acumulado: { min005: { value: 9 } } },
                vento: { velocidade_maxima: { value: 0 } },
                rio: { rio_nivel: { value: 6.6 }, rio_nivel_tendencia: { value: 0 } }
              }
            }]
          }
        }
      })
    };
  };

  it('filters high-risk events by the enabled alert categories', async () => {
    const originalFetch = globalThis.fetch;
    const originalDbPath = process.env.DB_PATH;
    process.env.DB_PATH = ':memory:';
    Sqlite.close();

    globalThis.fetch = fetchAlertingTelemetry;

    try {
      const unfiltered = await performRegionalRiskMonitoring({
        radiusKm: 25,
        defesaCivilMinSeverity: 'ORANGE',
        categoryMinSeverities: {
          chuva: 'YELLOW',
          temperatura: 'YELLOW',
          vento: 'YELLOW',
          umidade: 'YELLOW',
          rio: 'YELLOW'
        },
        alertCallback: null
      });
      assert.strictEqual(unfiltered.highRiskCount, 2);

      const riversOnly = await performRegionalRiskMonitoring({
        radiusKm: 25,
        defesaCivilMinSeverity: 'ORANGE',
        categoryMinSeverities: {
          chuva: 'OFF',
          temperatura: 'OFF',
          vento: 'OFF',
          umidade: 'OFF',
          rio: 'YELLOW'
        },
        alertCallback: null
      });
      assert.strictEqual(riversOnly.highRiskCount, 1);
      assert.match(riversOnly.events[0].type, /Elevação Crítica/);
    } finally {
      globalThis.fetch = originalFetch;
      Sqlite.close();
      if (originalDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalDbPath;
    }
  });

  it('writes alert_logs only for alerts actually dispatched, never once per scan cycle', async () => {
    const originalFetch = globalThis.fetch;
    const originalDbPath = process.env.DB_PATH;
    process.env.DB_PATH = ':memory:';
    Sqlite.close();

    globalThis.fetch = fetchAlertingTelemetry;

    try {
      const scan = await performRegionalRiskMonitoring({ radiusKm: 25, alertCallback: null });
      assert.strictEqual(scan.highRiskCount, 2, 'the mocked telemetry must raise two events');
      assert.strictEqual(
        getDatabase().count('alert_logs'),
        0,
        'a scan without dispatch must not write alert_logs'
      );

      const dispatch = createAlertDispatcher(async () => ({ sent: [{ chatId: '123', chunks: 1 }], failed: [] }));
      await dispatch(scan.events, { dataComplete: false });
      assert.strictEqual(
        getDatabase().count('alert_logs'),
        2,
        'a delivery during an incomplete cycle must still be recorded'
      );

      await dispatch(scan.events, { dataComplete: true });
      assert.strictEqual(getDatabase().count('alert_logs'), 2, 're-scanning an active alert must not duplicate rows');
    } finally {
      globalThis.fetch = originalFetch;
      Sqlite.close();
      if (originalDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalDbPath;
    }
  });

  it('does not report no-risk when forecasts fail or return empty payloads', async () => {
    const originalFetch = globalThis.fetch;
    const originalDbPath = process.env.DB_PATH;
    const originalSqliteDbPath = process.env.SQLITE_DB_PATH;
    const callbackEvents = [];

    process.env.DB_PATH = ':memory:';
    delete process.env.SQLITE_DB_PATH;
    Sqlite.close();
    let forecastRequests = 0;
    globalThis.fetch = async url => {
      if (String(url).includes('/avisos/ativos')) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (String(url).includes('/previsao/')) {
        forecastRequests += 1;
        if (forecastRequests === 1) throw new Error('simulated forecast outage');
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { tags_data: { qualle_meteorologia: [] } } })
      };
    };

    try {
      const result = await performRegionalRiskMonitoring({
        radiusKm: 25,
        alertCallback: events => callbackEvents.push(events)
      });

      assert.strictEqual(result.highRiskCount, 0);
      assert.strictEqual(result.dataQuality.complete, false);
      assert.strictEqual(result.dataQuality.forecastFailures, 6);
      assert.strictEqual(result.dataQuality.telemetryAvailable, false);
      assert.deepStrictEqual(callbackEvents, []);
    } finally {
      globalThis.fetch = originalFetch;
      Sqlite.close();
      if (originalDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalDbPath;
      if (originalSqliteDbPath === undefined) delete process.env.SQLITE_DB_PATH;
      else process.env.SQLITE_DB_PATH = originalSqliteDbPath;
    }
  });

  it('reports incomplete data cycles to the developer notifier', async () => {
    const originalFetch = globalThis.fetch;
    const originalDbPath = process.env.DB_PATH;
    const originalSqliteDbPath = process.env.SQLITE_DB_PATH;
    process.env.DB_PATH = ':memory:';
    delete process.env.SQLITE_DB_PATH;
    Sqlite.close();

    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const notifications = [];
    const monitor = startMonitoringService({
      radiusKm: 25,
      intervalMs: 60 * 60 * 1000,
      registerSignalHandlers: false,
      onOperationalError: payload => notifications.push(payload)
    });

    try {
      for (let attempt = 0; attempt < 100 && notifications.length === 0; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }

      const notification = notifications.find(payload => payload.key === 'monitor-data-quality');
      assert.ok(notification, 'an incomplete cycle must reach the developer notifier');
      assert.match(notification.error, /INMET|Defesa Civil/);
      assert.match(notification.details, /municípios/);
    } finally {
      monitor.stop();
      globalThis.fetch = originalFetch;
      Sqlite.close();
      if (originalDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalDbPath;
      if (originalSqliteDbPath === undefined) delete process.env.SQLITE_DB_PATH;
      else process.env.SQLITE_DB_PATH = originalSqliteDbPath;
    }
  });
});

describe('Strict forecast gating and operator message', () => {
  const benignTelemetry = {
    data: {
      tags_data: {
        qualle_meteorologia: [{
          codigo: 'DCRS-00032',
          data: {
            chuva: { acumulado: { min005: { value: 0 } } },
            vento: { velocidade_maxima: { value: 0 } },
            rio: { rio_nivel: { value: 1.5 }, rio_nivel_tendencia: { value: 0 } }
          }
        }]
      }
    }
  };

  const stub = failingCodes => {
    globalThis.fetch = async url => {
      const target = String(url);
      if (target.includes('/avisos/ativos')) return { ok: true, status: 200, json: async () => [] };
      if (target.includes('/previsao/')) {
        const code = target.split('/').pop();
        if (failingCodes.has(code)) return { ok: false, status: 404, json: async () => ({}) };
        const day = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
        const key = [
          String(day.getDate()).padStart(2, '0'),
          String(day.getMonth() + 1).padStart(2, '0'),
          day.getFullYear()
        ].join('/');
        return {
          ok: true,
          status: 200,
          json: async () => ({ [code]: { [key]: { temp_min: 18, temp_max: 26, umidade_min: 60, vento: 5 } } })
        };
      }
      return { ok: true, status: 200, json: async () => benignTelemetry };
    };
  };

  const runCycle = async (radiusKm, failingCodes) => {
    const originalFetch = globalThis.fetch;
    const originalDbPath = process.env.DB_PATH;
    process.env.DB_PATH = ':memory:';
    Sqlite.close();
    const cities = await getSurroundingCities(radiusKm);
    stub(failingCodes(cities));

    try {
      return await performRegionalRiskMonitoring({ radiusKm, alertCallback: null });
    } finally {
      globalThis.fetch = originalFetch;
      Sqlite.close();
      if (originalDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalDbPath;
    }
  };

  it('flags the cycle incomplete for a single missing municipality, with no tolerance', async () => {
    const scan = await runCycle(100, cities => new Set([cities[0].ibgeCode]));

    assert.strictEqual(scan.dataQuality.forecastFailures, 1);
    assert.strictEqual(scan.dataQuality.complete, false, 'one gap must still block the all-clear');
    assert.strictEqual(Number(scan.dataQuality.coveragePct.toFixed(1)), 97.4);
  });

  it('names the offending municipality and the coverage in the operator message', async () => {
    const originalFetch = globalThis.fetch;
    const originalDbPath = process.env.DB_PATH;
    process.env.DB_PATH = ':memory:';
    Sqlite.close();

    const cities = await getSurroundingCities(100);
    const target = cities[0];
    stub(new Set([target.ibgeCode]));

    try {
      const scan = await performRegionalRiskMonitoring({ radiusKm: 100, alertCallback: null });
      const message = scan.dataQuality.errors.join(' | ');

      assert.match(message, /INMET forecasts failed or were empty for 1 of 38 municipalities \(coverage 97\.4%\)/);
      assert.ok(message.includes(target.name), 'the operator must see which municipality is missing');
      assert.match(message, /\(HTTP 404\)/, 'the reason must be compact');
      assert.doesNotMatch(message, /https?:\/\//, 'no URLs in the operator message');
    } finally {
      globalThis.fetch = originalFetch;
      Sqlite.close();
      if (originalDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalDbPath;
    }
  });

  it('stays complete when every municipality delivers a forecast', async () => {
    const scan = await runCycle(100, () => new Set());

    assert.strictEqual(scan.dataQuality.forecastFailures, 0);
    assert.strictEqual(scan.dataQuality.complete, true);
    assert.deepStrictEqual(scan.dataQuality.errors, []);
    assert.strictEqual(scan.dataQuality.coveragePct, 100);
  });
});
