import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './fixture.js';

const require = createRequire(import.meta.url);

// Load the plugin with exactly what the settings screen saved.
async function run(f, config) {
  const { HomebridgeAPI } = require('./node_modules/homebridge/dist/api.js');
  const api = new HomebridgeAPI();
  let Platform;
  api.on('registerPlatform', (_, constructor) => { Platform = constructor; });
  require(join(f.installPath, 'powerview.node'))(api);
  const logs = [];
  const log = Object.assign(message => logs.push(message), { warn: message => logs.push(message) });
  const platform = new Platform(log, { ...config, radioRefreshMinutes: 0 }, api);
  await platform.start();
  const switches = [...platform.pairs.values()].map(pair => ({ name: pair.name, ready: !!pair.accessory, on: pair.on?.value }));
  api.emit('shutdown');
  return { switches, logs };
}

test('install and set up PowerView through Homebridge UI', { timeout: 120000 }, async t => {
  const f = await start();
  t.after(f.close);
  const { page, hub } = f;
  const ui = page.frameLocator('iframe');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  const enabled = page.getByRole('button', { name: 'Save', exact: true, disabled: false });
  const disabled = page.getByRole('button', { name: 'Save', exact: true, disabled: true });
  const room = name => ui.getByRole('checkbox', { name: 'Add a switch for ' + name, exact: true });
  const card = text => ui.locator('#rows .room').filter({ hasText: text });
  const made = ui.locator('#made .room');
  const button = name => ui.getByRole('button', { name, exact: true });
  const slider = name => ui.getByRole('slider', { name, exact: true });
  const switchName = ui.getByRole('textbox', { name: 'Switch name' });
  const heading = name => ui.getByRole('heading', { name, exact: true });
  const fits = async () => assert.ok(await ui.locator('body').evaluate(body => body.scrollWidth <= body.clientWidth), 'the page scrolls sideways');
  const saved = () => f.readConfig().platforms.find(p => p.platform === 'PowerView');
  const ready = ui.getByText(/Hub connected/);
  const shot = async name => {
    if (!process.env.SCREENSHOTS) return;
    mkdirSync(process.env.SCREENSHOTS, { recursive: true });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(process.env.SCREENSHOTS, name + '.png') });
  };
  const open = async (until = ready) => {
    await page.goto(f.origin + '/plugins');
    await page.getByRole('button', { name: 'Plugin Config' }).click();
    await until.waitFor();
  };
  const saveChanges = async () => {
    await enabled.waitFor();
    const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/config-editor/plugin/'));
    await save.click();
    assert.equal((await response).ok(), true);
    await page.locator('iframe').waitFor({ state: 'detached' });
  };
  let first;

  await t.test('install from the Plugins catalog and enter an address when no hub is found', async () => {
    const search = page.getByRole('textbox', { name: /Search for plugins/ });
    await search.fill(f.name);
    await search.press('Enter');
    await page.getByRole('button', { name: 'Install', exact: true }).click();
    await page.getByRole('button', { name: /^Install v/ }).first().click();
    await ui.getByText(/No PowerView hub found/).waitFor({ timeout: 30000 });
    await disabled.waitFor();
    await shot('1-no-hub');
    await ui.getByLabel('Hub address').fill('192.0.2.1');
    await ui.getByRole('button', { name: 'Connect', exact: true }).click();
    await ui.getByText(/did not answer/).waitFor();
    assert.equal(await ui.getByLabel('Hub address').inputValue(), '192.0.2.1');
    await ui.getByLabel('Hub address').fill('127.0.0.1:' + hub.port);
    await ui.getByRole('button', { name: 'Connect', exact: true }).click();
    await ready.waitFor();
    assert.equal(saved(), undefined);
  });

  await t.test('offer only scenes that work together, then save a switch the plugin accepts', async () => {
    assert.equal(await ui.locator('#rows .room').count(), 2);
    assert.equal(await ui.locator('#rows').getByText(/Mixed|Everything Down|Studio/).count(), 0);
    await enabled.waitFor();
    await room('Office Shades').check();
    const office = card('Office Left, Office Right');
    assert.deepEqual(await office.getByLabel('On runs').locator('option').allTextContents(), ['Office Open', 'Office Half']);
    await office.getByLabel('Switch name').fill(' ');
    await ui.getByText('Give each selected switch a name.').waitFor();
    await disabled.waitFor();
    await office.getByLabel('Switch name').fill('Work Blinds');
    await room('Den Shades').check();
    await shot('2-setup');
    await room('Den Shades').uncheck();
    await saveChanges();
    first = saved();
    assert.deepEqual(first.sceneSwitch, [{ name: 'Work Blinds', openSceneId: 2, closeSceneId: 3, shadeIds: [11, 12] }]);
    assert.equal(first.host, '127.0.0.1:' + hub.port);
    assert.ok(first._bridge.port > 0);
    assert.deepEqual(Object.keys(first).sort(), ['_bridge', 'host', 'name', 'platform', 'sceneSwitch']);
    assert.deepEqual((await run(f, first)).switches, [{ name: 'Work Blinds', ready: true, on: false }]);
  });

  await t.test('reopen on a phone and change a scene, shade type and position checks', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    await open();
    assert.ok(await room('Work Blinds').isChecked());
    await fits();
    await shot('3-phone');
    await card('Office Left').getByLabel('On runs').selectOption('Office Half');
    await ui.getByText('Shade types').click();
    await ui.getByLabel('Den Door').selectOption('Vertical vanes');
    // A switch only works with roller shades.
    assert.equal(await ui.locator('#rows .room').count(), 1);
    await ui.getByText('Position checks').click();
    await ui.getByLabel('Minutes between checks').fill('2000');
    await disabled.waitFor();
    await ui.getByLabel('Minutes between checks').fill('30');
    await ui.getByLabel(/Also check when/).check();
    await saveChanges();
    assert.deepEqual(saved(), { ...first, sceneSwitch: [{ ...first.sceneSwitch[0], openSceneId: 1 }],
      radioRefreshMinutes: 30, refreshShades: true, forceVerticalShades: [23] });
    await page.setViewportSize({ width: 1100, height: 830 });
  });

  await t.test('a scene deleted on the hub blocks saving until the switch is fixed or removed', async () => {
    const before = saved();
    hub.missing.add(1);
    await open();
    await ui.getByText(/scenes for Work Blinds changed on the hub/).waitFor();
    await disabled.waitFor();
    await shot('4-missing');
    await card('Office Left').getByLabel('On runs').selectOption('Office Open');
    await enabled.waitFor();
    await room('Work Blinds').uncheck();
    await saveChanges();
    assert.deepEqual(saved(), { ...before, sceneSwitch: [] });
    hub.missing.clear();
  });

  await t.test('switches from the separate file move into the settings unchanged', async () => {
    const pair = { name: 'Den', openSceneId: 4, closeSceneId: 5, shadeIds: [23, 21, 22] };
    writeFileSync(join(f.storage, 'powerview-scene-switch.json'), JSON.stringify(pair));
    const config = f.readConfig();
    config.platforms = config.platforms.map(p => p.platform === 'PowerView' ? { platform: 'PowerView', name: 'Shades', host: first.host, _bridge: first._bridge } : p);
    writeFileSync(join(f.storage, 'config.json'), JSON.stringify(config));
    await open();
    assert.ok(await room('Den').isChecked());
    await saveChanges();
    assert.deepEqual(saved(), { platform: 'PowerView', name: 'Shades', host: first.host, _bridge: first._bridge, sceneSwitch: [pair] });
  });

  await t.test('make a new switch with the wizard, which saves at once', async () => {
    const before = saved();
    const scenes = hub.scenes.size;
    hub.place(11, 40);
    hub.place(23, 100);
    await open();
    await button('Refresh').click();
    await button('New switch').click();
    await heading('New room switch').waitFor();
    await disabled.waitFor();
    assert.ok(await button('Continue').isDisabled());
    assert.ok(await ui.getByRole('checkbox', { name: /^Studio/ }).isDisabled());
    await ui.getByRole('checkbox', { name: 'Office', exact: true }).check();
    assert.ok(await ui.getByRole('checkbox', { name: 'Office Right', exact: true }).isChecked());
    await ui.getByRole('checkbox', { name: 'Office Right', exact: true }).uncheck();
    await ui.getByText('Choose at least two shades.').waitFor();
    await ui.getByRole('checkbox', { name: 'Den Door', exact: true }).check();
    await shot('5-shades');
    await button('Continue').click();
    await button('Use current positions').click();
    assert.equal(await slider('Office Left').inputValue(), '40');
    await slider('Den Door').fill('75');
    await shot('6-positions');
    // Going back keeps every choice.
    await button('Back').click();
    await button('Continue').click();
    assert.equal(await slider('Den Door').inputValue(), '75');
    await button('Continue').click();
    await switchName.fill('Office');
    await ui.getByText(/already has scenes with that name/).waitFor();
    assert.ok(await button('Create switch').isDisabled());
    await switchName.fill('Movie Time');
    await ui.getByText('Office Left 40%, Den Door 75%').waitFor();
    await ui.getByText(/These shades will move/).waitFor();
    await shot('7-review');
    assert.equal(hub.scenes.size, scenes);
    let resume;
    hub.pause = new Promise(done => { resume = done; });
    await button('Create switch').click();
    await heading('Creating Movie Time').waitFor();
    assert.equal(await button('Create switch').isVisible(), false);
    await shot('8-creating');
    hub.pause = undefined;
    resume();
    await ui.getByText(/Movie Time is ready/).waitFor();
    await ui.getByText('Hub connected · 6 shades · 9 scenes').waitFor();
    await ui.getByText('All shades are back where they were.').waitFor();
    await shot('9-created');
    const pair = saved().sceneSwitch.at(-1);
    assert.deepEqual(saved(), { ...before, sceneSwitch: [...before.sceneSwitch, pair] });
    assert.deepEqual({ ...pair, openSceneId: 0, closeSceneId: 0 }, { name: 'Movie Time', openSceneId: 0, closeSceneId: 0, shadeIds: [11, 23], createdScenes: true });
    assert.deepEqual(hub.scenes.get(pair.openSceneId), { name: 'Movie Time Open', members: { 11: 26214, 23: 49151 } });
    assert.deepEqual(hub.scenes.get(pair.closeSceneId), { name: 'Movie Time Close', members: { 11: 0, 23: 0 } });
    assert.deepEqual((await run(f, saved())).switches.map(({ name, ready }) => ({ name, ready })), [{ name: 'Den', ready: true }, { name: 'Movie Time', ready: true }]);
    // Its scenes are not offered a second time.
    assert.equal(await ui.locator('#rows').getByText('Office Left, Den Door').count(), 0);
  });

  await t.test('edit it on a phone, recover from a hub error, then delete it', async () => {
    const pair = saved().sceneSwitch.at(-1);
    await page.setViewportSize({ width: 375, height: 812 });
    await open();
    await fits();
    await button('Edit Movie Time').click();
    await heading('Edit Movie Time').waitFor();
    await fits();
    await button('Continue').click();
    assert.equal(await slider('Office Left').inputValue(), '40');
    await slider('Office Left').fill('90');
    await fits();
    await shot('10-phone-positions');
    await button('Continue').click();
    await ui.getByText(/^Office Left will move/).waitFor();
    await switchName.fill('Film');
    await fits();
    hub.override = (req, send) => req.method === 'PUT' ? send({}, 500) : false;
    await button('Save changes').click();
    await ui.getByText(/stopped partway through/).waitFor();
    assert.equal(await switchName.inputValue(), 'Film');
    hub.override = undefined;
    await button('Save changes').click();
    await ui.getByText(/Film is updated/).waitFor();
    assert.deepEqual(saved().sceneSwitch.at(-1), { ...pair, name: 'Film' });
    assert.deepEqual(hub.scenes.get(pair.openSceneId), { name: 'Film Open', members: { 11: 58982, 23: 49151 } });
    await shot('11-phone-list');
    await button('Delete Film').click();
    await shot('12-phone-delete');
    await button('Keep it').click();
    assert.ok(hub.scenes.has(pair.openSceneId));
    await button('Delete Film').click();
    await button('Delete switch').click();
    await ui.getByText(/Film is deleted/).waitFor();
    assert.equal(await made.count(), 0);
    assert.ok(!hub.scenes.has(pair.openSceneId) && !hub.scenes.has(pair.closeSceneId));
    assert.deepEqual(saved().sceneSwitch.map(({ name }) => name), ['Den']);
    await page.setViewportSize({ width: 1100, height: 830 });
  });

  await t.test('a hub without usable scenes still offers the wizard, in dark mode too', async () => {
    for (const id of hub.scenes.keys()) hub.missing.add(id);
    const config = f.readConfig();
    config.platforms = config.platforms.filter(p => p.platform !== 'PowerView');
    config.platforms[0].lightingMode = 'dark';
    writeFileSync(join(f.storage, 'config.json'), JSON.stringify(config));
    writeFileSync(join(f.storage, 'powerview-scene-switch.json'), '[]');
    f.simulate({ hosts: { 'powerview-hub.local': hub.port } });
    await page.emulateMedia({ colorScheme: 'dark' });
    await open();
    assert.equal(await ui.locator('#found').isVisible(), false);
    await button('New switch').click();
    await ui.getByRole('checkbox', { name: 'Office', exact: true }).check();
    await button('Continue').click();
    await shot('13-dark-positions');
    await button('Continue').click();
    assert.equal(await switchName.inputValue(), 'Office Shades');
    await shot('14-dark-review');
    await button('Create switch').click();
    await ui.getByText(/Office Shades is ready/).waitFor();
    const first = saved();
    assert.equal(first.host, undefined);
    assert.ok(first._bridge.port > 0);
    assert.equal(first.sceneSwitch.length, 1);
  });

  // The settings screen must never run a scene. A sceneId would.
  assert.ok(!hub.calls.some(call => call.startsWith('GET') && call.includes('sceneId')));
  assert.deepEqual(f.pageErrors, []);
});
