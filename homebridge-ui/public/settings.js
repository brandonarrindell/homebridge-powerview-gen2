(() => {
  'use strict';
  const hb = window.homebridge;
  hb.disableSaveButton();
  const byId = id => document.getElementById(id);
  const messages = {
    missing: 'No PowerView hub found. Enter its address to connect.',
    unreachable: 'That address did not answer. Check it and make sure the hub is on.',
    unsupported: 'That device did not answer like a PowerView Gen 2 hub. Gen 1 and Gen 3 hubs are not supported.',
    address: 'Enter an IP address or hostname, such as 192.168.1.20.',
    multiple: 'This plugin needs a single PowerView platform. Check the Homebridge configuration.',
    storage: 'Homebridge could not read its settings. Check storage permissions.',
    config: 'Homebridge could not update these settings. Reopen the plugin and try again.',
  };
  const TYPES = ['Automatic', 'Roller', 'Top-down/bottom-up', 'Horizontal vanes', 'Vertical vanes'];
  const FORCED = [, 'forceRollerShades', 'forceTopBottomShades', 'forceHorizontalShades', 'forceVerticalShades'];
  const list = value => Array.isArray(value) ? value : [];
  let original, hub, revision = 0, busy = false;
  const forced = new Map();
  let rows;

  function show(id) {
    for (const view of ['locate', 'settings', 'loading']) byId(view).hidden = id !== view;
    hb.fixScrollHeight();
  }

  function notice(text = '') {
    byId('notice').textContent = text;
    byId('notice').hidden = !text;
  }

  const typeOf = shade => forced.get(shade.id) || shade.type;
  const keyOf = ids => [...ids].sort((a, b) => a - b).join();

  // A scene works in a switch if it only lifts roller shades: every one open, or every one closed.
  function classify(scene, shades) {
    const lifts = scene.targets.map(t => t.axes.length === 1 && t.axes[0].kind === 1 ? t.axes[0].raw : -1);
    if (lifts.length < 2 || lifts.includes(-1)) return;
    if (!scene.targets.every(t => shades.has(t.id) && typeOf(shades.get(t.id)) === 1)) return;
    if (lifts.every(raw => raw > 0)) return { open: true, lift: lifts.reduce((a, b) => a + b) };
    if (lifts.every(raw => raw === 0)) return { open: false };
  }

  function suggestName(shades, scene) {
    const words = shades.map(shade => shade.name.split(/\s+/));
    const shared = [];
    while (words[0][shared.length] && words.every(w => w[shared.length] === words[0][shared.length])) shared.push(words[0][shared.length]);
    const room = shared.join(' ') || scene.name.replace(/\b(open|up|all|shades|blinds)\b/gi, '').replace(/\s+/g, ' ').trim();
    return (room ? room + ' Shades' : 'Shades').slice(0, 64);
  }

  function groups() {
    const shades = new Map(hub.shades.map(shade => [shade.id, shade]));
    const result = new Map();
    for (const scene of hub.scenes) {
      const kind = classify(scene, shades);
      if (!kind) continue;
      const ids = scene.targets.map(t => t.id);
      const key = keyOf(ids);
      if (!result.has(key)) result.set(key, { ids, open: [], close: [], shades: ids.map(id => shades.get(id)) });
      const group = result.get(key);
      if (kind.open) group.open.push({ ...scene, lift: kind.lift }); else group.close.push(scene);
    }
    for (const [key, group] of result) {
      group.open.sort((a, b) => b.lift - a.lift);
      if (!group.open.length || !group.close.length) result.delete(key);
    }
    return result;
  }

  function options(select, scenes, value) {
    select.replaceChildren(...scenes.map(scene => new Option(scene.name, scene.id)));
    if (value && !scenes.some(scene => scene.id === value)) select.prepend(new Option('Scene ' + value + ' (missing)', value));
    select.value = value;
  }

  // Keep every saved switch, even if its scenes are gone, and offer the rest.
  function render() {
    const found = groups();
    const covered = new Set();
    for (const row of rows) {
      const group = row.group = found.get(keyOf(row.ids));
      if (group) covered.add(keyOf(row.ids));
    }
    rows = rows.filter(row => row.group || row.saved);
    for (const [key, group] of found) {
      if (covered.has(key)) continue;
      rows.push({ group, ids: group.ids, name: suggestName(group.shades, group.open[0]), up: group.open[0].id, down: group.close[0].id, checked: false });
    }
    const names = new Map(hub.shades.map(shade => [shade.id, shade.name]));
    byId('rows').replaceChildren(...rows.map(row => {
      const el = byId('row').content.firstElementChild.cloneNode(true);
      const get = selector => el.querySelector(selector);
      el.querySelector('strong').textContent = row.ids.length + ' shades';
      el.querySelector('small').textContent = row.ids.map(id => names.get(id) || 'Shade ' + id + ' (missing)').join(', ');
      row.el = { checkbox: get('input[type=checkbox]'), options: get('.options'), name: get('.name'), on: get('.on'), off: get('.off') };
      row.el.name.value = row.name;
      options(row.el.on, row.group?.open || [], row.up);
      options(row.el.off, row.group?.close || [], row.down);
      row.el.checkbox.onchange = () => { row.checked = row.el.checkbox.checked; void changed(); };
      row.el.name.oninput = () => { row.name = row.el.name.value; void changed(); };
      row.el.on.onchange = () => { row.up = Number(row.el.on.value); void changed(); };
      row.el.off.onchange = () => { row.down = Number(row.el.off.value); void changed(); };
      return el;
    }));
    byId('empty').hidden = rows.length > 0;
    byId('intro').hidden = !rows.length;
  }

  function renderShades() {
    byId('shades').replaceChildren(...hub.shades.map(shade => {
      const field = document.createElement('div');
      field.className = 'field';
      const label = document.createElement('label');
      const select = document.createElement('select');
      select.className = 'form-select form-control';
      select.id = 'shade-' + shade.id;
      label.htmlFor = select.id;
      label.textContent = shade.name;
      select.append(...TYPES.map((name, i) => new Option(i ? name : 'Automatic (' + TYPES[shade.type] + ')', i)));
      select.value = forced.get(shade.id) || 0;
      select.onchange = () => {
        if (Number(select.value)) forced.set(shade.id, Number(select.value)); else forced.delete(shade.id);
        render();
        void changed();
      };
      field.append(label, select);
      return field;
    }));
  }

  function block() {
    const next = { ...original, platform: original.platform || 'PowerView', name: original.name || 'PowerView' };
    if (hub.host) next.host = hub.host; else delete next.host;
    const switches = rows.filter(row => row.checked).map(row => ({
      ...row.saved, name: row.name.trim(), openSceneId: row.up, closeSceneId: row.down, shadeIds: row.saved ? row.saved.shadeIds : row.ids,
    }));
    // An empty list also turns off switches kept in the older separate file.
    if (switches.length || original.sceneSwitch != null || hub.file) next.sceneSwitch = switches;
    const minutes = Number(byId('minutes').value);
    if (minutes !== 15 || original.radioRefreshMinutes !== undefined) next.radioRefreshMinutes = minutes;
    if (byId('live').checked || original.refreshShades !== undefined) next.refreshShades = byId('live').checked;
    FORCED.forEach((key, type) => {
      const ids = [...forced].filter(([, value]) => value === type).map(([id]) => id);
      if (ids.length || original[key]) next[key] = ids;
    });
    if (hub.bridge && !next._bridge) next._bridge = hub.bridge;
    return next;
  }

  // Use Homebridge's native Save and Close. updatePluginConfig only stages the draft.
  async function changed() {
    const current = ++revision;
    hb.disableSaveButton();
    let warning = '';
    const used = new Set();
    for (const row of rows) {
      row.el.checkbox.checked = row.checked;
      row.el.checkbox.setAttribute('aria-label', 'Add a switch for ' + row.name);
      row.el.options.hidden = !row.checked;
      const bad = row.checked && (!row.name.trim() || /[\p{Cc}\p{Cf}]/u.test(row.name));
      row.el.name.setAttribute('aria-invalid', String(bad));
      if (!row.checked) continue;
      const known = row.group?.open.some(s => s.id === row.up) && row.group.close.some(s => s.id === row.down);
      if (!known) warning ||= 'The scenes for ' + (row.name.trim() || 'a switch') + ' changed on the hub. Choose others or clear its checkbox.';
      if (bad) warning ||= 'Give each selected switch a name.';
      if (used.has(row.up) || used.has(row.down)) warning ||= 'Use each scene in only one switch.';
      used.add(row.up).add(row.down);
    }
    const minutes = byId('minutes');
    const badMinutes = !/^\d+$/.test(minutes.value) || Number(minutes.value) > 1440;
    minutes.setAttribute('aria-invalid', String(badMinutes));
    if (badMinutes) warning ||= 'Enter a whole number of minutes from 0 to 1440.';
    byId('validation').textContent = warning;
    byId('validation').hidden = !warning;
    hb.fixScrollHeight();
    if (warning) return;
    try {
      await hb.updatePluginConfig([block()]);
      if (current === revision) hb.enableSaveButton();
    } catch {
      if (current === revision) notice(messages.config);
    }
  }

  function connected(result) {
    hub = result;
    if (!rows) {
      const saved = original.sceneSwitch === undefined ? result.file : original.sceneSwitch;
      rows = (Array.isArray(saved) ? saved : saved ? [saved] : []).filter(pair => pair && Array.isArray(pair.shadeIds)).map(pair => ({
        saved: pair, ids: pair.shadeIds, name: String(pair.name ?? ''), up: pair.openSceneId, down: pair.closeSceneId, checked: true,
      }));
    }
    const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
    byId('summary').textContent = 'Hub connected · ' + count(hub.shades.length, 'shade') + ' · ' + count(hub.scenes.length, 'scene');
    byId('host').value = hub.host;
    render();
    renderShades();
    show('settings');
    void changed();
  }

  async function connect(host) {
    if (busy) return;
    busy = true;
    revision++;
    hb.disableSaveButton();
    notice();
    show('loading');
    try {
      const result = await hb.request('/open', { host });
      if (result.status === 'connected') { connected(result); return; }
      notice(messages[result.status] || messages.storage);
      show(['multiple', 'storage'].includes(result.status) ? '' : 'locate');
    } catch {
      notice('Homebridge lost the connection. Reopen the plugin settings and try again.');
      show('');
    } finally { busy = false; }
  }

  byId('locate').onsubmit = event => {
    event.preventDefault();
    const host = byId('host').value.trim();
    if (host) void connect(host); else notice(messages.address);
  };
  byId('search').onclick = () => connect('');
  byId('refresh').onclick = () => connect(hub.host);
  byId('change').onclick = () => {
    revision++;
    hb.disableSaveButton();
    notice();
    show('locate');
    byId('host').focus();
  };
  byId('minutes').oninput = byId('live').onchange = () => void changed();
  for (const id of ['types', 'advanced']) byId(id).ontoggle = () => hb.fixScrollHeight();

  hb.addEventListener('ready', async () => {
    hb.disableSaveButton();
    try {
      const blocks = await hb.getPluginConfig();
      if (blocks.length > 1) { notice(messages.multiple); show(''); return; }
      original = blocks[0] || {};
      FORCED.forEach((key, type) => { for (const id of list(original[key])) if (!forced.has(id)) forced.set(id, type); });
      byId('minutes').value = original.radioRefreshMinutes ?? 15;
      byId('live').checked = original.refreshShades === true;
      byId('host').value = original.host || '';
      await connect(original.host || '');
    } catch {
      notice(messages.config);
      show('');
    }
  }, { once: true });
})();
