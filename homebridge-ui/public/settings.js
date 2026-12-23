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
    write: 'The hub could not save the switch. Nothing was kept. Try again in a moment.',
    partial: 'The hub stopped partway through. Edit the switch again to finish the change.',
    leftover: 'The hub could not save the switch, and one of its scenes may still be there. You can delete it in the PowerView app.',
    changed: 'This switch changed on the hub. Refresh and try again.',
    duplicate: 'The hub already has scenes with that name. Choose another name.',
    room: 'The hub has no rooms. Add one in the PowerView app, then try again.',
    input: 'Check the shades, positions and name, then try again.',
  };
  const TYPES = ['Automatic', 'Roller', 'Top-down/bottom-up', 'Horizontal vanes', 'Vertical vanes'];
  const FORCED = [, 'forceRollerShades', 'forceTopBottomShades', 'forceHorizontalShades', 'forceVerticalShades'];
  const list = value => Array.isArray(value) ? value : [];
  const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  const percent = raw => Math.round(raw * 100 / 65535);
  let original, hub, revision = 0, busy = false;
  const forced = new Map();
  let rows;

  function show(id) {
    for (const view of ['locate', 'settings', 'loading', 'wizard', 'saving']) byId(view).hidden = id !== view;
    hb.fixScrollHeight();
  }

  function message(id, text = '') {
    byId(id).textContent = text;
    byId(id).hidden = !text;
    hb.fixScrollHeight();
  }

  function notice(text) {
    message('success');
    message('notice', text);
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
    const own = new Set(rows.filter(row => row.managed).flatMap(row => [row.up, row.down]));
    for (const scene of hub.scenes) {
      if (own.has(scene.id)) continue;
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
      if (row.managed) continue;
      const group = row.group = found.get(keyOf(row.ids));
      if (group) covered.add(keyOf(row.ids));
    }
    rows = rows.filter(row => row.managed || row.group || row.saved);
    for (const [key, group] of found) {
      if (covered.has(key)) continue;
      rows.push({ group, ids: group.ids, name: suggestName(group.shades, group.open[0]), up: group.open[0].id, down: group.close[0].id, checked: false });
    }
    byId('summary').textContent = 'Hub connected · ' + count(hub.shades.length, 'shade') + ' · ' + count(hub.scenes.length, 'scene');
    const names = new Map(hub.shades.map(shade => [shade.id, shade.name]));
    renderManaged(names);
    const others = rows.filter(row => !row.managed);
    byId('found').hidden = !others.length;
    byId('rows').replaceChildren(...others.map(row => {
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
  }

  const sceneOf = id => hub.scenes.find(scene => scene.id === id);

  // How far each shade opens, if both scenes still belong together.
  function opening(row) {
    const shades = new Map(hub.shades.map(shade => [shade.id, shade]));
    const open = sceneOf(row.up);
    const close = sceneOf(row.down);
    if (!open || !close || !classify(open, shades)?.open || classify(close, shades)?.open !== false) return;
    if (keyOf(open.targets.map(t => t.id)) !== keyOf(row.ids) || keyOf(close.targets.map(t => t.id)) !== keyOf(row.ids)) return;
    return new Map(open.targets.map(t => [t.id, Math.max(1, percent(t.axes[0].raw))]));
  }

  function renderManaged(names) {
    byId('made').replaceChildren(...rows.filter(row => row.managed).map(row => {
      const el = byId('card').content.firstElementChild.cloneNode(true);
      const get = selector => el.querySelector(selector);
      const open = opening(row);
      get('strong').textContent = row.name;
      get('small').textContent = row.ids.map(id => (names.get(id) || 'Shade ' + id + ' (missing)') + (open && open.get(id) < 100 ? ' ' + open.get(id) + '%' : '')).join(', ');
      const gone = !sceneOf(row.up) || !sceneOf(row.down);
      const renamed = !gone && (sceneOf(row.up).name !== row.name + ' Open' || sceneOf(row.down).name !== row.name + ' Close');
      get('.problem').hidden = !!open && !renamed;
      get('.problem').textContent = gone ? 'Its scenes are no longer on the hub. Delete this switch and create it again.'
        : renamed ? 'Its scenes were renamed on the hub, so they can’t be edited here. Deleting this switch leaves renamed scenes on the hub.'
        : 'Its scenes were changed outside this screen. Edit the switch to fix them.';
      get('.edit').hidden = gone || renamed;
      get('.edit').setAttribute('aria-label', 'Edit ' + row.name);
      get('.delete').setAttribute('aria-label', 'Delete ' + row.name);
      get('.edit').onclick = () => startWizard(row);
      get('.delete').onclick = () => { get('.confirm').hidden = false; get('.yes').focus(); hb.fixScrollHeight(); };
      get('.no').onclick = () => { get('.confirm').hidden = true; get('.delete').focus(); hb.fixScrollHeight(); };
      get('.yes').onclick = () => remove(row);
      return el;
    }));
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

  function base() {
    const next = { ...original, platform: original.platform || 'PowerView', name: original.name || 'PowerView' };
    if (hub.host) next.host = hub.host; else delete next.host;
    if (hub.bridge && !next._bridge) next._bridge = hub.bridge;
    return next;
  }

  function savedPairs() {
    const saved = original.sceneSwitch === undefined ? hub.file : original.sceneSwitch;
    return (Array.isArray(saved) ? saved : [saved]).filter(pair => pair && Array.isArray(pair.shadeIds));
  }

  function addTypes(next) {
    FORCED.forEach((key, type) => {
      const ids = [...forced].filter(([, value]) => value === type).map(([id]) => id);
      if (ids.length || original[key]) next[key] = ids;
    });
    return next;
  }

  // Creating and deleting take effect at once. Keep other unsaved changes out,
  // except shade types, which decide what a switch can hold.
  async function persist(change) {
    const next = addTypes({ ...base(), sceneSwitch: change(savedPairs()) });
    await hb.updatePluginConfig([next]);
    await hb.savePluginConfig();
    original = next;
  }

  function block() {
    const next = base();
    const switches = rows.filter(row => row.checked).map(row => row.managed ? row.saved : {
      ...row.saved, name: row.name.trim(), openSceneId: row.up, closeSceneId: row.down, shadeIds: row.saved ? row.saved.shadeIds : row.ids,
    });
    // An empty list also turns off switches kept in the older separate file.
    if (switches.length || original.sceneSwitch != null || hub.file) next.sceneSwitch = switches;
    const minutes = Number(byId('minutes').value);
    if (minutes !== 15 || original.radioRefreshMinutes !== undefined) next.radioRefreshMinutes = minutes;
    if (byId('live').checked || original.refreshShades !== undefined) next.refreshShades = byId('live').checked;
    return addTypes(next);
  }

  // Use Homebridge's native Save and Close. updatePluginConfig only stages the draft.
  async function changed() {
    const current = ++revision;
    hb.disableSaveButton();
    let warning = '';
    const used = new Set();
    for (const row of rows) {
      if (row.managed) {
        used.add(row.up).add(row.down);
        continue;
      }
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

  function rowOf(pair) {
    return { saved: pair, ids: pair.shadeIds, name: String(pair.name ?? ''), up: pair.openSceneId, down: pair.closeSceneId, checked: true,
      managed: pair.createdScenes === true };
  }

  function connected(result) {
    hub = result;
    if (!rows) {
      rows = savedPairs().map(pair => rowOf(pair));
    }
    byId('host').value = hub.host;
    render();
    renderShades();
    show('settings');
    // Match the sliders and checkboxes to the user's Homebridge theme.
    byId('powerview').style.setProperty('--accent', getComputedStyle(byId('new')).backgroundColor);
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

  // ---- New and edited switches ----

  let draft;
  const roller = shade => typeOf(shade) === 1;

  function startWizard(row) {
    const open = row && opening(row);
    const scene = row && sceneOf(row.up);
    // A scene edited elsewhere can still say how far its shades open.
    const partly = new Map((scene?.targets ?? []).filter(t => t.axes[0]?.kind === 1 && t.axes[0].raw > 0).map(t => [t.id, Math.max(1, percent(t.axes[0].raw))]));
    draft = { row, before: open, step: 1, open: new Map(), name: row?.name ?? '', named: !!row };
    for (const id of row?.ids ?? []) {
      if (hub.shades.some(shade => shade.id === id && roller(shade))) draft.open.set(id, open?.get(id) ?? partly.get(id) ?? 100);
    }
    revision++;
    hb.disableSaveButton();
    notice();
    renderRooms();
    step(1);
  }

  const chosen = () => hub.shades.filter(shade => draft.open.has(shade.id));

  function renderRooms() {
    const groups = new Map(hub.rooms.map(room => [room.id, { name: room.name, shades: [] }]));
    const other = { name: hub.rooms.length ? 'Other shades' : 'All shades', shades: [] };
    for (const shade of hub.shades) (groups.get(shade.roomId) ?? other).shades.push(shade);
    byId('rooms').replaceChildren(...[...groups.values(), other].filter(group => group.shades.length).map(group => {
      const field = document.createElement('fieldset');
      const usable = group.shades.filter(roller);
      const boxes = [];
      const box = (text, note, className) => {
        const label = document.createElement('label');
        label.className = 'pick' + className;
        const input = document.createElement('input');
        input.type = 'checkbox';
        const span = document.createElement('span');
        span.textContent = text;
        if (note) span.append(Object.assign(document.createElement('small'), { textContent: note }));
        label.append(input, span);
        field.append(label);
        return input;
      };
      const all = box(group.name, '', ' all');
      all.disabled = !usable.length;
      const sync = () => {
        const on = usable.filter(shade => draft.open.has(shade.id)).length;
        all.checked = on > 0 && on === usable.length;
        all.indeterminate = on > 0 && on < usable.length;
        for (const [shade, input] of boxes) input.checked = draft.open.has(shade.id);
        check();
      };
      const pick = (shade, on) => { if (!on) draft.open.delete(shade.id); else if (!draft.open.has(shade.id)) draft.open.set(shade.id, 100); };
      for (const shade of group.shades) {
        const input = box(shade.name, roller(shade) ? '' : 'Only roller shades can be in a room switch', '');
        input.disabled = !roller(shade);
        input.onchange = () => { pick(shade, input.checked); sync(); };
        boxes.push([shade, input]);
      }
      all.onchange = () => { for (const shade of usable) pick(shade, all.checked); sync(); };
      sync();
      return field;
    }));
  }

  function renderPositions() {
    byId('as-now').hidden = !chosen().some(shade => shade.position > 0);
    byId('positions').replaceChildren(...chosen().map(shade => {
      const el = byId('slider').content.firstElementChild.cloneNode(true);
      const input = el.querySelector('input');
      const label = el.querySelector('label');
      input.id = 'open-' + shade.id;
      label.htmlFor = input.id;
      label.textContent = shade.name;
      const draw = () => {
        const value = Number(input.value);
        draft.open.set(shade.id, value);
        el.querySelector('output').textContent = value + '%';
        input.setAttribute('aria-valuetext', value + '% open');
        el.querySelector('.window > span').style.height = 100 - value + '%';
      };
      input.value = draft.open.get(shade.id);
      input.oninput = draw;
      draw();
      return el;
    }));
  }

  function draftName() {
    const shades = chosen();
    const rooms = shades.map(shade => hub.rooms.find(room => room.id === shade.roomId)?.name).filter(Boolean);
    const room = rooms.length === shades.length && new Set(rooms).size === 1 ? rooms[0] : '';
    return (room ? room + ' Shades' : suggestName(shades, { name: rooms[0] ?? '' })).slice(0, 40).trim();
  }

  // Shades whose saved positions change. The hub moves each of them.
  function moving() {
    if (!draft.before) return chosen();
    return chosen().filter(shade => draft.before.get(shade.id) !== draft.open.get(shade.id));
  }

  function renderReview() {
    if (!draft.named) draft.name = draftName();
    byId('name').value = draft.name;
    byId('review-on').textContent = chosen().map(shade => shade.name + ' ' + draft.open.get(shade.id) + '%').join(', ');
    byId('review-off').textContent = 'All shades closed';
    const shades = moving();
    const some = shades.length < draft.open.size;
    message('moving', !shades.length ? '' : (some ? shades.map(shade => shade.name).join(', ') + ' will move. ' : 'These shades will move. ')
      + 'The hub moves each shade as its position is saved. Afterwards they go back to where they were. This can take a few minutes.');
  }

  function problem() {
    if (draft.step === 1) return draft.open.size < 2 ? 'Choose at least two shades.' : '';
    if (draft.step !== 3) return '';
    const name = draft.name.trim();
    if (!name || /[\p{Cc}\p{Cf}]/u.test(name)) return 'Give the switch a name.';
    const names = [name + ' Open', name + ' Close'].map(n => n.toLowerCase());
    const own = [draft.row?.up, draft.row?.down];
    return hub.scenes.some(scene => !own.includes(scene.id) && names.includes(scene.name.toLowerCase())) ? messages.duplicate : '';
  }

  function check() {
    const text = problem();
    byId('wizard-problem').textContent = text;
    byId('next').disabled = !!text;
    byId('name').setAttribute('aria-invalid', String(draft.step === 3 && !!text));
    const name = draft.name.trim();
    byId('name-help').textContent = name ? 'The hub will have two scenes named “' + name + ' Open” and “' + name + ' Close”.' : 'This is the name you say to Siri.';
    hb.fixScrollHeight();
  }

  function step(number) {
    draft.step = number;
    byId('wizard-title').textContent = draft.row ? 'Edit ' + draft.row.name : 'New room switch';
    for (const el of byId('wizard').querySelectorAll('[data-step]')) el.hidden = Number(el.dataset.step) !== number;
    [...byId('steps').children].forEach((el, i) => {
      el.classList.toggle('past', i + 1 < number);
      if (i + 1 === number) el.setAttribute('aria-current', 'step'); else el.removeAttribute('aria-current');
    });
    if (number === 2) renderPositions();
    if (number === 3) renderReview();
    byId('back').textContent = number === 1 ? 'Cancel' : 'Back';
    byId('next').textContent = number < 3 ? 'Continue' : draft.row ? 'Save changes' : 'Create switch';
    check();
    show('wizard');
    byId('wizard-title').focus();
  }

  function leave() {
    draft = undefined;
    render();
    show('settings');
    void changed();
  }

  function progress(title, done = 0, total = 1, text = '') {
    byId('saving-title').textContent = title;
    byId('bar').max = total;
    byId('bar').value = done;
    byId('saving-step').textContent = text;
  }

  async function finishWizard() {
    if (busy) return;
    busy = true;
    const { row } = draft;
    const name = draft.name.trim();
    const shades = chosen().map(shade => ({ id: shade.id, open: draft.open.get(shade.id) }));
    message('returning');
    progress(row ? 'Saving ' + name : 'Creating ' + name, 0, 1, 'Checking the hub…');
    show('saving');
    try {
      const result = await hb.request('/save', { up: row?.up, down: row?.down, name, shades });
      if (result.status !== 'connected') {
        notice(messages[result.status] || messages.storage);
        show('wizard');
        return;
      }
      const pair = { ...row?.saved, name, openSceneId: result.up, closeSceneId: result.down, shadeIds: shades.map(shade => shade.id), createdScenes: true };
      hub = { ...hub, scenes: result.scenes };
      try {
        await persist(pairs => row ? pairs.map(p => p.openSceneId === row.up && p.closeSceneId === row.down ? pair : p) : [...pairs, pair]);
      } catch {
        if (!row) await hb.request('/delete', { up: pair.openSceneId, down: pair.closeSceneId });
        notice(messages.config);
        show('wizard');
        return;
      }
      if (row) Object.assign(row, rowOf(pair)); else rows.push(rowOf(pair));
      leave();
      message('success', name + (row ? ' is updated.' : ' is ready.') + ' Restart Homebridge to use it in Apple Home.');
    } catch {
      notice('Homebridge lost the connection. Reopen the plugin settings and try again.');
      show('');
    } finally { busy = false; }
  }

  async function remove(row) {
    if (busy) return;
    busy = true;
    revision++;
    hb.disableSaveButton();
    notice();
    progress('Deleting ' + row.name);
    show('saving');
    try {
      await persist(pairs => pairs.filter(p => p.openSceneId !== row.up || p.closeSceneId !== row.down));
      rows = rows.filter(other => other !== row);
      const result = await hb.request('/delete', { up: row.up, down: row.down });
      if (result.status === 'connected') hub = { ...hub, scenes: result.scenes };
      leave();
      if (result.status === 'connected') message('success', row.name + ' is deleted. Restart Homebridge to remove it from Apple Home.');
      else notice(row.name + ' is deleted, but its scenes are still on the hub. You can delete them in the PowerView app.');
    } catch {
      leave();
      notice(messages.config);
    } finally { busy = false; }
  }

  byId('wizard').onsubmit = event => {
    event.preventDefault();
    if (problem()) return;
    notice();
    if (draft.step < 3) step(draft.step + 1); else void finishWizard();
  };
  byId('back').onclick = () => {
    notice();
    if (draft.step > 1) step(draft.step - 1); else leave();
  };
  byId('name').oninput = event => {
    draft.name = event.target.value;
    draft.named = true;
    check();
  };
  byId('all-open').onclick = () => {
    for (const id of draft.open.keys()) draft.open.set(id, 100);
    renderPositions();
  };
  byId('as-now').onclick = () => {
    for (const shade of chosen()) if (shade.position > 0) draft.open.set(shade.id, shade.position);
    renderPositions();
  };
  byId('new').onclick = () => startWizard();
  hb.addEventListener('progress', ({ data }) => {
    progress(byId('saving-title').textContent, data.done, data.total, data.label ? 'Saving ' + data.label + '…' : 'Updating scenes…');
  });
  hb.addEventListener('shades', ({ data }) => {
    const names = data.failed.map(id => hub.shades.find(shade => shade.id === id)?.name || 'Shade ' + id);
    if (data.done < data.total) message('returning', 'Putting shades back where they were… ' + data.done + ' of ' + data.total + ' done.');
    else message('returning', names.length ? names.join(', ') + ' did not go back. Check ' + (names.length === 1 ? 'it' : 'them') + ' and move ' + (names.length === 1 ? 'it' : 'them') + ' from Apple Home.' : 'All shades are back where they were.');
  });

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
    byId('powerview').dataset.bsTheme = await hb.userCurrentLightingMode().catch(() => 'light');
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
