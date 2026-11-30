import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';

const playwrightPath = process.env.FE_MAP_PLAYWRIGHT ?? join(process.env.APPDATA, 'npm/node_modules/playwright/index.mjs');
const { chromium } = await import(pathToFileURL(playwrightPath));
const phase = process.argv[2] ?? 'after';
if (!['before', 'after', 'baseline_replay', 'probe_before', 'probe_after'].includes(phase)) {
  throw new Error('Use before, after, baseline_replay, probe_before, or probe_after');
}
const output = process.env.FE_MAP_EVIDENCE_DIR ?? 'tmp/fe-map-glitch-01/recheck';
const screenshotDir = join(output, 'screenshots');
const diagnostics = join(output, 'diagnostics');
await mkdir(screenshotDir, { recursive: true });
await mkdir(diagnostics, { recursive: true });
const log = { phase, camera: {}, diagnostics: [], layers: {}, checks: {} };
const originalBasemap = ['baseline_replay', 'probe_before'].includes(phase);
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--log-file=' + resolve(diagnostics, 'chromium.log')],
});
try {
  log.browser = browser.version();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, ignoreHTTPSErrors: true, reducedMotion: 'reduce' });
  const cdp = await page.context().newCDPSession(page);
  page.on('console', message => {
    if (['warning', 'error'].includes(message.type())) log.diagnostics.push([message.type(), message.text().slice(0, 500)]);
  });
  page.on('pageerror', error => log.diagnostics.push(['pageerror', error.message]));
  page.on('requestfailed', req => log.diagnostics.push(['requestfailed', req.url(), req.failure()?.errorText]));
  page.on('response', res => { if (res.status() >= 400) log.diagnostics.push(['http', res.status(), res.url()]); });
  if (originalBasemap) {
    await page.route('**/src/components/map/basemaps.js*', async route => {
      const response = await route.fetch();
      const source = await response.text();
      const original = source
        .replace(/^import \{ buildBasemapGeometry \}.*\r?\n/m, '')
        .replace('const { land: LAND, coast: COAST } = buildBasemapGeometry(feature(countries110, countries110.objects.countries));',
          'const LAND = feature(countries110, countries110.objects.countries);')
        .replace(/^    coast: \{ type: 'geojson', data: COAST \},.*\r?\n/m, '')
        .replace("id: 'coast', type: 'line', source: 'coast'", "id: 'coast', type: 'line', source: 'land'");
      assert.notEqual(original, source);
      assert.ok(!original.includes('buildBasemapGeometry') || original.includes('sourceMappingURL='));
      await route.fulfill({ response, body: original });
    });
  }
  const url = 'http://localhost:5173/#/network/network_intel';
  const start = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  const bindMap = async () => {
    await page.locator('.maplibregl-canvas').waitFor({ timeout: 15000 });
    await page.waitForFunction(() => {
      const element = document.querySelector('.maplibregl-map');
      const key = Object.keys(element).find(key => key.startsWith('__reactFiber'));
      for (let fiber = element[key]; fiber; fiber = fiber.return) {
        if (fiber.type?.name !== 'GlMap') continue;
        const refs = [];
        for (let hook = fiber.memoizedState; hook; hook = hook.next) {
          if (hook.memoizedState?.current) refs.push(hook.memoizedState.current);
        }
        const map = refs.find(ref => ref.getStyle && ref.getProjection);
        const overlay = refs.find(ref => ref.setProps && ref._deck);
        if (!map?.loaded() || !overlay) return false;
        window.diagnosticMap = map;
        window.diagnosticOverlay = overlay;
        window.diagnosticModel = () => refs.find(ref => Array.isArray(ref.corridorPaths));
        return true;
      }
      return false;
    }, null, { timeout: 15000 });
  };
  const settle = () => page.waitForTimeout(650);
  const button = name => page.getByRole('button', { name, exact: true }).first();
  const canvas = () => page.locator('.wm-root').filter({ has: page.locator('.maplibregl-canvas') }).first();
  const shot = async (name, isDiagnostic = false, svg = false) => {
    const root = svg ? page.locator('.wm-root').first() : canvas();
    const clip = await root.evaluate(element => {
      element.scrollIntoView({ block: 'center', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      return { x: rect.x + scrollX, y: rect.y + scrollY, width: rect.width, height: rect.height, scale: 1 };
    });
    const png = await cdp.send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true });
    await writeFile(join(isDiagnostic ? diagnostics : screenshotDir, name + '.png'), Buffer.from(png.data, 'base64'));
  };
  const camera = () => page.evaluate(() => {
    const map = window.diagnosticMap;
    return { center: map.getCenter().toArray(), zoom: map.getZoom(), bearing: map.getBearing(),
      pitch: map.getPitch(), projection: map.getProjection().type, worldCopies: map.getRenderWorldCopies(),
      size: [map.getCanvas().width, map.getCanvas().height], atlasLayers: map.getStyle().layers.map(l => l.id),
      deckLayers: window.diagnosticOverlay._props.layers.map(l => l.id) };
  });
  const jump = async (center, zoom) => {
    await page.evaluate(({center, zoom}) => window.diagnosticMap.jumpTo({center, zoom, bearing: 0, pitch: 0}), {center, zoom});
    await settle();
  };
  const isolate = async (condition, mapLayers, deckPattern) => {
    await page.evaluate(({ mapLayers, deckPattern }) => {
      const map = window.diagnosticMap;
      const overlay = window.diagnosticOverlay;
      for (const id of ['land', 'coast', 'borders']) map.setLayoutProperty(id, 'visibility', mapLayers.includes(id) ? 'visible' : 'none');
      overlay.setProps({ layerFilter: ({ layer }) => new RegExp(deckPattern).test(layer.id) });
      map.triggerRepaint();
    }, {mapLayers, deckPattern});
    await settle();
    log.layers[condition] = { ...(await camera()), visibleBase: ['sea', ...mapLayers], allowedDeck: deckPattern };
    await shot(condition, true);
  };
  const check = async (id, run) => {
    try { log.checks[id] = { status: 'pass', result: await run() }; }
    catch (error) { log.checks[id] = { status: 'fail', error: error.message }; }
  };
  const sourceGeometry = () => page.evaluate(() => {
    const layers = window.diagnosticOverlay._props.layers;
    const routes = layers.find(layer => layer.id === 'routes')?.props.data ?? [];
    const ports = layers.find(layer => layer.id === 'ports')?.props.data ?? [];
    return {
      routes: routes.map(({id, from, to, path, route, serviceObjs}) => ({
        id, from, to, path, source: route.source, modelNm: route.model_nm, nm: route.nm,
        serviceIds: serviceObjs.map(service => service.id)
      })),
      ports: ports.map(({code, coords}) => ({code, coords}))
    };
  });
  const dataSummary = ({routes, ports}) => ({
    routes: routes.length, ports: ports.length,
    routeSources: Object.fromEntries([...new Set(routes.map(route => route.source))].map(source =>
      [source, routes.filter(route => route.source === source).length])),
    routeHash: createHash('sha256').update(JSON.stringify(routes)).digest('hex'),
    portHash: createHash('sha256').update(JSON.stringify(ports)).digest('hex')
  });
  const routePoint = () => page.evaluate(() => {
    const map = window.diagnosticMap;
    const deck = window.diagnosticOverlay._deck;
    const mapRect = map.getCanvas().getBoundingClientRect();
    const routes = window.diagnosticOverlay._props.layers.find(l => l.id === 'routes').props.data;
    for (const route of routes.slice().sort((a, b) => b.path.length - a.path.length)) {
      const {x, y} = map.project(route.path[Math.floor(route.path.length / 2)]);
      if (x < 280 || x > mapRect.width - 30 || y < 48 || y > mapRect.height - 65) continue;
      const picked = deck.pickObject({x, y, radius: 1});
      if (picked?.layer?.id === 'routes') return {x: x + mapRect.x, y: y + mapRect.y, id: picked.object.serviceObjs[0].id};
    }
    return null;
  });
  await bindMap();
  await settle();
  log.initialStableMs = Date.now() - start;
  const result = await page.request.get('http://localhost:5173/pipeline_output.json');
  const resultText = await result.body();
  log.pipelineSha256 = createHash('sha256').update(resultText).digest('hex');
  const data = JSON.parse(resultText);
  log.pipeline = { keys: Object.keys(data), dataset: data.dataset_run ?? data.test_scorecard?.dataset_run };
  log.camera.flat = await camera();
  log.renderedPlan = dataSummary(await sourceGeometry());
  log.region = await page.getByText(/Network Canvas/).first().textContent();
  await shot('flat_' + phase, phase === 'baseline_replay' || phase.startsWith('probe'));
  if (phase.startsWith('probe')) {
    await check('Route hover and click against the original camera', async () => {
      await page.evaluate(() => {
        const deck = window.diagnosticOverlay._deck;
        const onClick = deck.props.onClick;
        window.diagnosticClicks = [];
        deck.setProps({onClick: (entry, event) => {
          window.diagnosticClicks.push([entry.layer?.id, entry.object?.id, event.type]);
          return onClick(entry, event);
        }});
        document.addEventListener('click', event => window.diagnosticClicks.push(['DOM', event.target.className]), true);
      });
      const point = await routePoint();
      await page.mouse.move(point.x, point.y);
      const tip = page.locator('.gl-tip').first();
      await tip.waitFor({state:'visible', timeout: 8000});
      const tooltip = await tip.textContent();
      await page.mouse.click(point.x, point.y, {delay: 100});
      await settle();
      const selection = await page.getByText(/Single Service Route/).allTextContents();
      const clicks = await page.evaluate(() => window.diagnosticClicks);
      return { point, tooltip, clicks, selection };
    });
  } else {

  if (phase === 'before') {
    await isolate('flat_basemap', ['land', 'coast', 'borders'], '(?!)');
    await isolate('flat_borders', ['borders'], '(?!)');
    await isolate('flat_land', ['land'], '(?!)');
    await isolate('flat_coast', ['coast'], '(?!)');
    await isolate('flat_routes', [], '^routes($|-)');
    await isolate('flat_ports', [], '^(ports|port-labels)($|-)');
    await isolate('flat_empty', [], '(?!)');
    await page.evaluate(() => {
      for (const id of ['land', 'coast', 'borders']) window.diagnosticMap.setLayoutProperty(id, 'visibility', 'visible');
      window.diagnosticOverlay.setProps({ layerFilter: null });
    });
  }

  await button('Globe').click();
  await page.waitForFunction(() => window.diagnosticMap.getProjection().type === 'globe');
  await jump([65, -17], 1.45);
  log.camera.globe = await camera();
  await shot('globe_' + phase, phase === 'baseline_replay');
  if (phase === 'baseline_replay') {
    await button('2D').click();
    await page.waitForFunction(() => window.diagnosticMap.getProjection().type === 'mercator');
    await jump(log.camera.flat.center, log.camera.flat.zoom);
    const original = await page.evaluate(() => window.diagnosticMap.getStyle().sources.land.data);
    for (const [id, name] of [['242', 'fiji'], ['643', 'russia']]) {
      await page.evaluate(({id, original}) => window.diagnosticMap.getSource('land').setData({
        ...original, features: original.features.filter(f => f.id === id)
      }), { id, original });
      await isolate('flat_only_' + name, ['land', 'coast'], '(?!)');
    }
  }
  if (phase === 'before') {
    await isolate('globe_basemap', ['land', 'coast', 'borders'], '(?!)');
    await isolate('globe_borders', ['borders'], '(?!)');
    await isolate('globe_land', ['land'], '(?!)');
    await isolate('globe_coast', ['coast'], '(?!)');
    await isolate('globe_routes', [], '^routes($|-)');
    await isolate('globe_ports', [], '^(ports|port-labels)($|-)');
  }
  if (phase === 'after') {
    await check('Globe rotation', async () => {
      const box = await page.locator('.maplibregl-canvas').boundingBox();
      const old = await camera();
      await page.mouse.move(box.x + box.width * 0.52, box.y + box.height * 0.36);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * 0.52, { steps: 8 });
      await page.mouse.up(); await settle();
      assert.notDeepEqual((await camera()).center, old.center);
      return await camera();
    });
    await check('V06-V07 projection lifecycle', async () => {
      const original = await camera();
      for (let i = 0; i < 3; i++) {
        await button('2D').click();
        await page.waitForFunction(() => window.diagnosticMap.getProjection().type === 'mercator');
        await button('Globe').click();
        await page.waitForFunction(() => window.diagnosticMap.getProjection().type === 'globe');
      }
      await settle();
      const end = await camera();
      assert.deepEqual(end.atlasLayers, original.atlasLayers);
      assert.deepEqual(end.deckLayers, original.deckLayers);
      return end;
    });
    await button('2D').click();
    await page.waitForFunction(() => window.diagnosticMap.getProjection().type === 'mercator');
    await check('V08-V11 camera interactions', async () => {
      await jump([179, 58], 2.6);
      await shot('antimeridian_after');
      const start = await camera();
      await button('Zoom in').click(); await settle();
      assert.ok((await camera()).zoom > start.zoom);
      await button('Zoom out').click(); await settle();
      const box = await page.locator('.maplibregl-canvas').boundingBox();
      await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.48);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.46, box.y + box.height * 0.58, { steps: 12 });
      await page.mouse.up(); await settle();
      const panned = await camera();
      assert.notDeepEqual(panned.center, start.center);
      await shot('panned_after');
      await button('Fit the map to the ports shown').click(); await settle();
      assert.notDeepEqual((await camera()).center, panned.center);
      return { start, panned, fit: await camera() };
    });
    await check('V12 resize', async () => {
      const old = await camera();
      await page.setViewportSize({ width: 1350, height: 900 }); await settle();
      const resized = await camera();
      assert.notEqual(old.size[0], resized.size[0]);
      await page.setViewportSize({ width: 1600, height: 1000 }); await settle();
      return resized.size;
    });
    await check('V13-V14 reload and remount', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' }); await bindMap();
      await page.evaluate(() => { location.hash = '#/network/demand_intel'; });
      await page.locator('.maplibregl-canvas').waitFor({ state: 'detached', timeout: 8000 });
      await page.evaluate(() => { location.hash = '#/network/network_intel'; });
      await bindMap();
      return await camera();
    });
    await check('V15 layer switching', async () => {
      await button('Layers').click();
      const layers = page.getByRole('checkbox', { name: 'Service legs', exact: false }).first();
      await layers.uncheck(); await settle();
      assert.ok(!(await camera()).deckLayers.includes('routes'));
      await layers.check(); await settle();
      assert.ok((await camera()).deckLayers.includes('routes'));
      await button('Layers').click();
      return await camera();
    });
    await check('V17 port data', async () => {
      const model = await sourceGeometry();
      const csv = await readFile('data/raw/WorldSmall/ports.csv', 'utf8');
      const portsByCode = new Map(csv.trim().split(/\r?\n/).slice(1).map(line => {
        const [code, , , , , lon, lat] = line.split('\t');
        return [code, [Number(lon), Number(lat)]];
      }));
      assert.equal(model.ports.length, 47);
      for (const port of model.ports) assert.deepEqual(port.coords, portsByCode.get(port.code), port.code);
      return dataSummary(model);
    });
    await check('Regional filter', async () => {
      const asia = page.getByRole('button', { name: /^ASIA PACIFIC \(/i }).first();
      await asia.click({timeout: 8000});
      const region = await page.getByText(/Network Canvas — ASIA PACIFIC/).first().textContent({timeout: 8000});
      await settle();
      const model = dataSummary(await sourceGeometry());
      assert.ok(model.routes > 0 && model.routes < log.renderedPlan.routes);
      await page.getByRole('button', { name: /^WORLD \(/i }).first().click();
      await page.getByText(log.region, {exact:true}).first().waitFor({timeout:8000});
      await settle();
      return {region, model};
    });
    await check('V18 map route hover and click', async () => {
      await canvas().evaluate(el => el.scrollIntoView({block:'center', behavior:'instant'}));
      const point = await page.evaluate(() => {
        const map = window.diagnosticMap;
        const deck = window.diagnosticOverlay._deck;
        const mapRect = map.getCanvas().getBoundingClientRect();
        const routes = window.diagnosticOverlay._props.layers.find(l => l.id === 'routes').props.data;
        for (const route of routes.slice().sort((a, b) => b.path.length - a.path.length)) {
          const {x, y} = map.project(route.path[Math.floor(route.path.length / 2)]);
          if (x < 280 || x > mapRect.width - 30 || y < 48 || y > mapRect.height - 65) continue;
          const picked = deck.pickObject({x, y, radius: 1});
          if (picked?.layer?.id === 'routes') return {x: x + mapRect.x, y: y + mapRect.y, id: picked.object.serviceObjs[0].id};
        }
        return null;
      });
      assert.ok(point, 'pick an actual visible service leg');
      await page.mouse.move(point.x, point.y);
      const tip = page.locator('.gl-tip').first();
      await tip.waitFor({ state: 'visible', timeout: 8000 });
      const tooltip = await tip.textContent();
      await page.mouse.click(point.x, point.y);
      await page.getByText(/Single Service Route/).first().waitFor({ timeout: 6000 });
      await settle();
      assert.ok((await camera()).deckLayers.includes('insp-legs'));
      await shot('selected_services_after');
      const selected = await page.getByText(/Single Service Route/).first().textContent();
      assert.ok(selected.includes(point.id));
      return { layerIds: (await camera()).deckLayers, selected, tooltip };
    });
    if (!log.checks['V18 map route hover and click']?.result) {
      await check('V16 selected service', async () => {
        const row = page.getByRole('button', {name: /^Inspect service /}).first();
        await row.click({timeout: 8000});
        const selected = await page.getByText(/Single Service Route/).first().textContent({timeout: 6000});
        await settle();
        assert.ok((await camera()).deckLayers.includes('insp-legs'));
        await shot('selected_services_after');
        return selected;
      });
    } else {
      log.checks['V16 selected service'] = {status: 'pass', result: log.checks['V18 map route hover and click'].result.selected};
    }
    // Remount the same current run for the SVG baseline camera and screenshot.
    await page.reload({waitUntil: 'domcontentloaded'});
    await bindMap();
    await settle();
    const picker = page.locator('#run-picker');
    const alternate = await picker.locator('option').evaluateAll(options =>
      options.find(option => option.value.startsWith('baltic/'))?.value
      ?? options.find(option => option.value !== 'current')?.value);
    if (!alternate) log.checks['Recorded-run switch and return'] = {status:'unavailable', detail:'Only Latest local run has a pipeline payload'};
    else await check('Recorded-run switch and return', async () => {
      const endpoint = alternate.startsWith('extra:') ? '/api/runs/extra/' + alternate.slice(6) : '/api/runs/' + alternate;
      const response = page.waitForResponse(res => res.url().includes(endpoint) && res.url().includes('pipeline_output') && res.ok(), {timeout: 12000});
      await picker.selectOption(alternate);
      await response;
      await settle();
      await bindMap();
      const alternateTitle = await page.getByText(/Network Canvas/).first().textContent();
      const alternateMap = dataSummary(await sourceGeometry());
      await picker.selectOption('current');
      await page.getByText(log.region, {exact:true}).first().waitFor({timeout: 10000});
      await settle();
      const currentMap = dataSummary(await sourceGeometry());
      assert.equal(currentMap.routeHash, log.renderedPlan.routeHash);
      assert.equal(currentMap.portHash, log.renderedPlan.portHash);
      return {alternate, alternateTitle, alternateMap, currentMap};
    });
  }
  if (phase !== 'baseline_replay') {
  await button('Use the classic SVG map').click();
  await button('Use the WebGL map').waitFor();
  await page.waitForTimeout(1600);
  log.svg = await page.locator('.wm-root').first().evaluate(root => ({
    geographies: root.querySelectorAll('.rsm-geography').length, geographiesGroup: !!root.querySelector('.rsm-geographies'),
    paths: root.querySelectorAll('svg path').length, markers: root.querySelectorAll('.rsm-marker').length,
  }));
  await shot('svg_' + phase, false, true);
  if (phase === 'after') {
    await button('Use the WebGL map').click();
    await bindMap();
    log.checks.svgBack = { status: 'pass', result: await camera() };
  }
  }
  }
} finally {
  await writeFile(join(output, 'browser_' + phase + '.json'), JSON.stringify(log, null, 2) + '\n');
  await browser.close();
}
