const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');

const MAP_URL = pathToFileURL(path.join(__dirname, 'app/src/main/assets/mindmap.html')).href;

async function openAttachmentTools(page) {
  const body = page.locator('.node.selected > .body > .body-content:is(.pdf-scroll, .image-scroll)');
  await body.dblclick({ position: { x: 12, y: 62 } });
  await page.locator('#annBar').waitFor();
}

async function beginAttachmentPen(page) {
  await openAttachmentTools(page);
  const pen = page.locator('#tbPen');
  const overlay = page.locator('#inkOverlay');
  if (!await overlay.isVisible() || await pen.getAttribute('aria-pressed') !== 'true') await pen.click();
  await overlay.waitFor();
}

async function downloadMapArchive(page) {
  await page.evaluate(() => MindMap.showJmmExport(nodes[0]));
  const save = page.getByRole('dialog', { name: 'Export JMM archive' }).getByRole('button', { name: 'Save JMM', exact: true });
  const [download] = await Promise.all([page.waitForEvent('download'), save.click()]);
  return download;
}

async function openExtrusionOptions(editor, gesture) {
  await editor.getByRole('button', { name: 'Extrude profile', exact: true })[gesture]();
  const options = editor.getByRole('button', { name: 'Extrusion options', exact: true });
  if (await options.isVisible()) await options[gesture]();
}

async function faceSketchPlane(editor, gesture = 'tap') {
  const top = editor.getByRole('button', { name: 'Top view', exact: true });
  if (await top.getAttribute('aria-pressed') !== 'true') await top[gesture]();
}

function pdfFixture(pageSizes, sourceText = '', artwork = '0 0 0 rg 60 520 240 130 re f\n') {
  const inkCommands = artwork +
    (sourceText ? `BT /F1 16 Tf 45 160 Td (${sourceText}) Tj ET\n` : '');
  const kids = pageSizes.map((_, index) => `${index + 3} 0 R`).join(' ');
  const streamId = pageSizes.length + 3;
  const font = sourceText ? ` /Resources << /Font << /F1 ${streamId + 1} 0 R >> >>` : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pageSizes.length} >>`,
    ...pageSizes.map(([width, height, rotation, crop]) => {
      const props = (rotation ? ` /Rotate ${rotation}` : '') + (crop ? ` /CropBox [${crop.join(' ')}]` : '');
      return `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}]${props}${font} /Contents ${streamId} 0 R >>`;
    }),
    `<< /Length ${inkCommands.length} >>\nstream\n${inkCommands}endstream`
  ];
  if (sourceText) objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let text = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  objects.forEach((object, index) => {
    offsets.push(String(text.length).padStart(10, '0') + ' 00000 n \n');
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = text.length;
  text += `xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

async function run() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(MAP_URL);
  await page.waitForTimeout(500);

  const tests = [];
  function test(name, fn) { tests.push({ name, fn }); }

  // === Core: Canvas & Nodes ===
  test('canvas loads', async () => {
    if (!await page.$('#canvas')) throw new Error('canvas missing');
  });
  test('root node exists', async () => {
    if ((await page.$$('.node')).length < 1) throw new Error('no nodes');
  });
  test('node has title element', async () => {
    if (!await page.$('.node .title')) throw new Error('no title');
  });

  test('layout only animates notes whose positions change', async () => {
    const layoutPage = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    try {
      await layoutPage.goto(MAP_URL);
      await layoutPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Open note layout',
          nodes: [
            { id: 4000, titleHtml: 'Layout test', x: 200, y: 250 },
            ...[1, 2, 3].map(i => ({
              id: 4000 + i, parentId: 4000, titleHtml: 'Open note ' + i,
              bodyHtml: '<p>A note with an open body.</p>', rolledUp: false,
              x: 400, y: 250 + 150 * i, bodyW: 180, bodyH: 96, side: 'right'
            }))
          ]
        });
      });
      await layoutPage.waitForTimeout(550);
      await layoutPage.evaluate(() => layoutHierarchical(nodes[0]));
      await layoutPage.waitForTimeout(350);
      const positions = () => layoutPage.evaluate(() => nodes.map(n => {
        const rect = n.el.getBoundingClientRect();
        return [n.id, n.x, n.y, rect.left, rect.top];
      }));
      const before = await positions();
      await layoutPage.evaluate(() => {
        window.movingNotes = new Set();
        content.addEventListener('transitionrun', event => {
          if (!['transform', 'left', 'top'].includes(event.propertyName)) return;
          const node = nodes.find(n => n.el === event.target);
          if (node) window.movingNotes.add(node.id);
        });
        layoutHierarchical(nodes[0]);
      });
      assert.deepEqual(await positions(), before);
      await layoutPage.waitForTimeout(350);
      assert.deepEqual(await layoutPage.evaluate(() => [...window.movingNotes]), []);

      await layoutPage.evaluate(() => {
        const root = nodes[0];
        const [, second, third] = root.children;
        root.children.splice(1, 2, third, second);
        layoutHierarchical(root);
      });
      await layoutPage.waitForTimeout(350);
      const after = await positions();
      assert.deepEqual(after.slice(0, 2), before.slice(0, 2));
      assert.equal(after[2][2], before[3][2]);
      assert.equal(after[3][2], before[2][2]);
      assert.deepEqual(await layoutPage.evaluate(() => [...window.movingNotes].sort()), [4002, 4003]);
    } finally {
      await layoutPage.close();
    }
  });

  // === Selection & Buttons ===
  test('selection and title editing preserve resized note bodies', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    mapPage.setDefaultTimeout(6000);
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => worldStack.length === 1);
      await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Note sizes',
          nodes: [
            { id: 4010, titleHtml: 'Unrolled note', bodyHtml: '<p>A note with a default body size.</p>', rolledUp: false },
            { id: 4011, parentId: 4010, titleHtml: 'Other note', side: 'right' }
          ]
        });
        panToNodeInstant(nodes[0]);
        canvas.scrollBy(80, 60);
      });
      const note = mapPage.locator('.node').filter({ hasText: 'Unrolled note' });
      const title = note.locator('.title');
      const otherTitle = mapPage.locator('.title').getByText('Other note', { exact: true });
      const measureBody = () => note.locator('.body.open').evaluate(el => [el.offsetWidth, el.offsetHeight]);
      const canvasView = () => mapPage.evaluate(() => [canvas.scrollLeft, canvas.scrollTop, pinchScale]);
      const defaultSize = await measureBody();
      const initialView = await canvasView();
      await title.click();
      await mapPage.waitForTimeout(400);
      assert.deepEqual(await measureBody(), defaultSize);
      assert.deepEqual(await canvasView(), initialView);

      const resizeGrip = note.locator(':scope > .body > .resize');
      assert.ok(await resizeGrip.isHidden());
      await note.locator(':scope > .body > .body-content').click();
      const handle = await resizeGrip.boundingBox();
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await mapPage.mouse.move(x, y);
      await mapPage.mouse.down();
      await mapPage.mouse.move(x + 40, y + 35);
      await mapPage.mouse.up();
      const manualSize = [defaultSize[0] + 40, defaultSize[1] + 35];
      assert.deepEqual(await measureBody(), manualSize);

      await otherTitle.click();
      await mapPage.waitForTimeout(400);
      assert.deepEqual(await measureBody(), manualSize);
      await title.click();
      await mapPage.waitForTimeout(400);
      assert.deepEqual(await measureBody(), manualSize);

      await title.dblclick();
      const titleEditor = title.locator('.ProseMirror[contenteditable="true"]');
      await titleEditor.press('End');
      await mapPage.keyboard.insertText(' with a title that wraps onto several lines');
      assert.deepEqual(await measureBody(), manualSize);
      await mapPage.getByRole('button', { name: 'Done', exact: true }).click();
      await title.getByText('Unrolled note with a title that wraps onto several lines', { exact: true }).waitFor();
      assert.deepEqual(await measureBody(), manualSize);

      const rollup = note.locator('.rollup');
      await rollup.click();
      await note.locator('.body.open').waitFor({ state: 'hidden' });
      await rollup.click();
      await mapPage.waitForFunction(() => {
        const node = nodes.find(n => n.id === 4010);
        const body = node.el.querySelector('.body.open');
        return body && parseFloat(getComputedStyle(body).height) === node.bodyH;
      });
      assert.deepEqual(await measureBody(), manualSize);

      await mapPage.evaluate(() => {
        const { content } = MindMap.prepareJmmSave();
        loadJsonData(JSON.parse(content));
      });
      assert.deepEqual(await measureBody(), manualSize);
    } finally {
      await mapPage.close();
    }
  });

  test('accepting a wrapped formula title fits the result and reflows its branch', async () => {
    const preview = await browser.newPage({ viewport: { width: 920, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8511, titleHtml: 'Short' },
          { id: 8512, parentId: 8511, side: 'left', titleHtml: 'Left child' },
          { id: 8513, parentId: 8511, side: 'right', titleHtml: 'Right child' }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const dimensions = () => preview.evaluate(() => {
        const node = nodes[0];
        const bar = node.el.querySelector(':scope > .titlebar');
        return {
          width: bar.offsetWidth,
          height: bar.offsetHeight,
          minimumHeight: bar.style.minHeight,
          foldOffset: node.el.querySelector(':scope > .fold').offsetTop,
          childOffsets: node.children.map(child => [child.x - node.x, child.y - node.y])
        };
      });
      const initial = await dimensions();
      const title = preview.locator('.node.selected > .titlebar > .title');
      await title.dblclick();
      await title.locator('.ProseMirror[contenteditable="true"]')
        .fill('=SUM(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25)');
      const editing = await dimensions();
      assert.ok(editing.width > initial.width);
      assert.ok(editing.height > initial.height);
      await preview.getByRole('button', { name: 'Done', exact: true }).click();
      assert.equal(await title.textContent(), '325');
      assert.deepEqual(await dimensions(), initial);
    } finally {
      await preview.close();
    }
  });

  test('editing a title pans the canvas to keep the pill above the keyboard', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 740 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8515, titleHtml: 'Root', x: 200, y: 100 },
          { id: 8516, parentId: 8515, titleHtml: 'Bottom title', x: 220, y: 810 }
        ] });
        const pill = nodes[1].el.getBoundingClientRect();
        canvas.scrollTop += pill.top - 650;
      });
      const title = preview.locator('.title').getByText('Bottom title', { exact: true });
      await title.dblclick();
      const editor = preview.locator('.title .ProseMirror[contenteditable="true"]');
      await editor.waitFor();
      const bottomBefore = await editor.evaluate(el => el.closest('.titlebar').getBoundingClientRect().bottom);
      assert.ok(bottomBefore > 550);
      await preview.evaluate(() => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: 380 });
        visualViewport.dispatchEvent(new Event('resize'));
      });
      await preview.waitForFunction(() =>
        editingNode.el.querySelector('.titlebar').getBoundingClientRect().bottom <= visualViewport.height - 8);
      assert.equal(await editor.evaluate(el => el === document.activeElement), true);
      await preview.keyboard.press('End');
      await preview.keyboard.insertText(' edited');
      await preview.getByRole('button', { name: 'Done', exact: true }).tap();
      assert.equal(await preview.locator('.title').getByText('Bottom title edited', { exact: true }).count(), 1);
      assert.equal(await preview.locator('#scrollSpacer').evaluate(el => el.style.minHeight), '');
    } finally {
      await preview.close();
    }
  });

  test('a tall body stays scrollable above the keyboard and restores its saved height', async () => {
    for (const mode of ['visual viewport', 'layout viewport']) {
      const viewport = { width: 393, height: 740 };
      const preview = await browser.newPage({ viewport, isMobile: true, hasTouch: true });
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(() => {
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 8520, titleHtml: 'Tall note', bodyW: 275, bodyH: 510, rolledUp: false, bodyType: 'document',
              bodyHtml: '<p>More body text</p>'.repeat(44) + '<p>Last line of the note</p>' }
          ] });
          select(nodes[0]);
          restoreJmmViewport({ zoom: 1.15, originX: 0, originY: 0,
            centerX: nodes[0].x + 130, centerY: nodes[0].y + 290 });
          openTiptapEditor(nodes[0], 'body');
        });
        const editor = preview.locator('.node.editing > .body > .body-content > .ProseMirror');
        await editor.waitFor();
        const body = preview.locator('#content > .node > .body.open');
        const original = await body.evaluate(el => [el.offsetHeight, el.style.height, nodes[0].bodyH]);
        const keyboard = async open => {
          const height = open ? 375 : viewport.height;
          if (mode === 'layout viewport') await preview.setViewportSize({ ...viewport, height });
          else await preview.evaluate(height => {
            Object.defineProperty(visualViewport, 'height', { configurable: true, value: height });
            visualViewport.dispatchEvent(new Event('resize'));
          }, height);
        };
        await keyboard(true);
        await preview.waitForFunction(() =>
          editingNode.el.getBoundingClientRect().bottom <= visualViewport.offsetTop + visualViewport.height,
        null, { timeout: 5000 });
        assert.ok(await body.evaluate(el => el.offsetHeight) < original[0], mode);
        assert.deepEqual(await body.evaluate(el => [el.style.height, nodes[0].bodyH]), original.slice(1));

        const lastLine = editor.getByText('Last line of the note', { exact: true });
        await lastLine.evaluate(line => {
          const host = line.closest('.body-content');
          host.scrollTop = host.scrollHeight;
        });
        const end = await lastLine.evaluate(line => ({
          scrollTop: line.closest('.body-content').scrollTop,
          bottom: line.getBoundingClientRect().bottom,
          keyboardTop: visualViewport.offsetTop + visualViewport.height
        }));
        assert.ok(end.scrollTop > 0 && end.bottom <= end.keyboardTop, JSON.stringify(end));
        await lastLine.evaluate(line => {
          const caret = document.createRange();
          caret.selectNodeContents(line);
          caret.collapse(false);
          tiptapEditor.focusSelection(caret);
        });
        await preview.keyboard.insertText(' edited');

        await keyboard(false);
        await preview.waitForFunction(height => editingNode.el.querySelector(':scope > .body').offsetHeight === height, original[0]);
        await keyboard(true);
        await preview.waitForFunction(height => editingNode.el.querySelector(':scope > .body').offsetHeight < height, original[0]);
        await preview.getByRole('button', { name: 'Done', exact: true }).tap();
        await preview.waitForFunction(height => !editingNode && nodes[0].el.querySelector(':scope > .body').offsetHeight === height, original[0]);
        assert.equal(await body.getByText('Last line of the note edited', { exact: true }).count(), 1);
        assert.deepEqual(await body.evaluate(el => [el.offsetHeight, el.style.height, nodes[0].bodyH]), original);
      } finally {
        await preview.close();
      }
    }
  });

  test('keyboard navigation and node creation pan clipped selections into view', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 360, height: 320 } });
    mapPage.setDefaultTimeout(5000);
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => worldStack.length === 1);
      await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Pan to selection',
          nodes: [
            { id: 4020, titleHtml: 'Root', x: 200, y: 200 },
            { id: 4021, parentId: 4020, titleHtml: 'Right', side: 'right', x: 800, y: 200 },
            { id: 4022, parentId: 4020, titleHtml: 'Nearby', side: 'right', x: 770, y: 260 },
            { id: 4023, parentId: 4020, titleHtml: 'Below', side: 'right', x: 800, y: 900 }
          ]
        });
        restoreJmmViewport({ zoom: 1.25, originX: 250, originY: 240, centerX: 250, centerY: 240 });
      });
      const view = () => mapPage.evaluate(() => [canvas.scrollLeft, canvas.scrollTop, pinchScale]);
      const waitForVisibleSelection = id => mapPage.waitForFunction(id => {
        if (!selected || selected.id !== id) return false;
        const elements = [selected.el.querySelector('.titlebar'), document.getElementById('btnAddChild'),
          document.getElementById('btnAddSibling')];
        const viewport = canvas.getBoundingClientRect();
        return elements.map(el => el.getBoundingClientRect()).filter(rect => rect.width && rect.height)
          .every(rect => rect.left >= viewport.left && rect.right <= viewport.left + canvas.clientWidth
            && rect.top >= viewport.top && rect.bottom <= viewport.top + canvas.clientHeight);
      }, id);
      await mapPage.keyboard.press('ArrowRight');
      await waitForVisibleSelection(4020);
      const before = await view();
      await mapPage.keyboard.press('ArrowRight');
      await waitForVisibleSelection(4021);
      const right = await view();
      assert.ok(right[0] > before[0]);
      await mapPage.keyboard.press('ArrowDown');
      await waitForVisibleSelection(4022);
      assert.deepEqual(await view(), right);
      await mapPage.keyboard.press('ArrowDown');
      await waitForVisibleSelection(4023);
      const below = await view();
      assert.ok(below[1] > right[1]);
      await mapPage.keyboard.press('ArrowLeft');
      await waitForVisibleSelection(4020);
      assert.equal((await view())[2], before[2]);

      await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Node creation',
          nodes: [{ id: 4030, titleHtml: 'A long root title for a narrow canvas' }]
        });
      });
      await mapPage.keyboard.press('ArrowRight');
      await waitForVisibleSelection(4030);
      const beforeChild = await view();
      await mapPage.keyboard.press('Tab');
      const child = await mapPage.evaluate(() => selected.id);
      assert.notEqual(child, 4030);
      await waitForVisibleSelection(child);
      const afterChild = await view();
      assert.ok(afterChild[0] > beforeChild[0]);
      for (let i = 0; i < 8; i++) await mapPage.keyboard.press('Enter');
      const sibling = await mapPage.evaluate(() => selected.id);
      assert.notEqual(sibling, child);
      await waitForVisibleSelection(sibling);
      const afterSibling = await view();
      assert.ok(afterSibling[1] > afterChild[1]);
      assert.equal(afterSibling[2], beforeChild[2]);
    } finally {
      await mapPage.close();
    }
  });

  test('node submenus stack above their parent and close with it', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 470, height: 460 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => { select(nodes[0]); panToNodeInstant(nodes[0]); });
      await mapPage.waitForFunction(() => selected && !selected._justSelected);
      await mapPage.locator('.node.selected .dots').click();
      await mapPage.locator('#menu button[title="Share"]').click();
      const aligned = await mapPage.locator('#shareMenu').evaluate(menu => {
        const rows = [...menu.querySelectorAll('button.menu-action')];
        const positions = rows.map(button => button.querySelector('span').getBoundingClientRect().left);
        return rows.every(button => button.querySelector('svg[aria-hidden]')) && new Set(positions).size === 1;
      });
      assert.ok(aligned, 'Menu icons and labels should align');
      const state = await mapPage.locator('#shareMenu').evaluate(menu => {
        const rect = menu.getBoundingClientRect();
        return {
          count: document.querySelectorAll('[data-node-submenu]').length,
          inFront: Number(getComputedStyle(menu).zIndex) > Number(getComputedStyle(document.getElementById('menu')).zIndex),
          fits: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
        };
      });
      assert.deepEqual(state, { count: 1, inFront: true, fits: true });
      await mapPage.mouse.click(5, 410);
      assert.equal(await mapPage.locator('#menu').isVisible(), false);
      assert.equal(await mapPage.locator('[data-node-submenu]').count(), 0);
    } finally {
      await mapPage.close();
    }
  });

  test('outside clicks and taps dismiss popups over the canvas and toolbar', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({ viewport: { width: 440, height: 780 }, isMobile: touch, hasTouch: touch });
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        preview.setDefaultTimeout(6000);
        const press = locator => touch ? locator.tap() : locator.click();
        const outside = () => touch ? preview.touchscreen.tap(8, 760) : preview.mouse.click(8, 760);
        const trigger = preview.locator('#tbCanvasBg');
        const bgMenu = preview.locator('#canvasBgMenu');
        const palette = preview.getByRole('dialog', { name: 'Choose color' });
        const minimap = preview.locator('#tbMinimap');
        const background = await preview.evaluate(() => JSON.stringify(canvasBackground));

        await press(trigger);
        await bgMenu.waitFor();
        await press(minimap);
        await bgMenu.waitFor({ state: 'detached' });
        assert.ok(await preview.evaluate(() => minimapVisible));
        await press(minimap);

        await press(trigger);
        await press(bgMenu.getByRole('button', { name: 'Color', exact: true }));
        await palette.waitFor();
        await outside();
        await palette.waitFor({ state: 'detached' });
        assert.ok(await bgMenu.isVisible());
        assert.equal(await preview.evaluate(() => JSON.stringify(canvasBackground)), background);
        await outside();
        await bgMenu.waitFor({ state: 'detached' });

        await press(trigger);
        await press(trigger);
        await bgMenu.waitFor({ state: 'detached' });
      } finally {
        await preview.close();
      }
    }
  });

  test('ink stays visible over a styled note while editing at map zoom and after JMM reopen', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 880, height: 640 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Ink', nodes: [
          { id: 4150, titleHtml: 'Ink note', bodyHtml: '<p>Note text</p>', rolledUp: false, bodyW: 340, bodyH: 210, x: 400, y: 400 }
        ] });
        const note = nodes[0];
        setBoardBackground(note, 'color', '#e3f2fd');
        restoreJmmViewport({ zoom: 1.4, originX: 400, originY: 400, centerX: 570, centerY: 495 });
        select(note);
        openTiptapEditor(note, 'body');
      });
      await mapPage.locator('#editAnnotate').click();
      await mapPage.waitForFunction(() => editorAnnotating && !editorMaximized && pinchScale === 1.4);
      const layer = mapPage.locator('#inkOverlay');
      const box = await layer.boundingBox();
      const x = box.x + 50;
      const y = box.y + 80;
      assert.equal(await mapPage.evaluate(({ x, y }) => document.elementFromPoint(x, y).id, { x, y }), 'inkOverlay');
      await mapPage.mouse.move(x, y);
      await mapPage.mouse.down();
      await mapPage.mouse.move(x + 95, y + 14, { steps: 10 });
      await mapPage.mouse.up();
      const painted = await mapPage.evaluate(() => {
        const { x, y } = inkOverlay.pen.getBoundingClientRect();
        const host = inkHost().getBoundingClientRect();
        const stroke = inkOverlay.strokes[0];
        return { painted: inkOverlay.penCtx.getImageData(0, 0, 180, 120).data.some((value, i) => i % 4 === 3 && value > 0),
          x: stroke.pts[0][0], aligned: Math.abs(x - host.x) < 1 && Math.abs(y - host.y) < 1 };
      });
      assert.equal(painted.painted && painted.aligned, true);
      assert.ok(Math.abs(painted.x - 50 / 1.4) < 2);
      await mapPage.getByRole('button', { name: 'Pointer', exact: true }).click();
      await layer.waitFor({ state: 'hidden' });
      await mapPage.getByRole('button', { name: 'Pen', exact: true }).click();
      await layer.waitFor();
      assert.equal(await mapPage.evaluate(() => inkOverlay.strokes.length), 1);
      await mapPage.locator('#annPlus').click();
      const insertMenu = mapPage.locator('#plusMenu');
      await insertMenu.getByRole('button', { name: 'Table', exact: true }).waitFor();
      await mapPage.locator('#annText').click();
      await insertMenu.waitFor({ state: 'hidden' });
      await mapPage.locator('#tbDone').click();
      await mapPage.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await mapPage.locator('.node .body.open').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(227, 242, 253)');
      assert.equal(await mapPage.locator('svg.body-ink polyline').count(), 1);
      assert.equal(await mapPage.locator('svg.body-ink').isVisible(), true);
    } finally {
      await mapPage.close();
    }
  });

  test('node properties group settings and share a palette with editable defaults', async () => {
    const preview = await browser.newPage({ viewport: { width: 390, height: 640 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Properties', nodes: [
          { id: 7756, titleHtml: 'Example', bodyHtml: '<p>Example content</p>',
            background: { type: 'color', color: '#e3f2fd' }, rolledUp: false }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const popup = preview.locator('#menu');
      const props = preview.getByRole('dialog', { name: 'Node properties' });
      const picker = preview.getByRole('dialog', { name: 'Choose color' });
      const editor = preview.getByRole('dialog', { name: 'Edit palette color' });
      const open = async () => {
        await preview.waitForFunction(() => !selected._justSelected);
        await preview.locator('.node.selected > .titlebar > .dots').tap();
        assert.equal(await popup.getByRole('button', { name: 'Pill shape' }).count(), 0);
        await popup.getByRole('button', { name: 'Node properties' }).tap();
      };
      const chooseColor = () => props.getByRole('button', { name: 'Color', exact: true }).tap();
      await open();
      const bounds = await props.boundingBox();
      for (const tab of ['Layout', 'Data', 'Tasks', 'Appearance']) {
        await props.getByRole('tab', { name: tab, exact: true }).tap();
        assert.deepEqual(await props.boundingBox(), bounds);
        assert.equal(await props.getByRole('tabpanel').count(), 1);
      }
      await chooseColor();
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#e3f2fd');
      await picker.locator('[data-color="#43a047"]').click({ delay: 580 });
      const colorPlane = await editor.locator('#ceSat').boundingBox();
      await preview.touchscreen.tap(colorPlane.x + colorPlane.width * .65, colorPlane.y + colorPlane.height * .8);
      assert.ok(Number(await editor.getByRole('slider', { name: 'Brightness' }).inputValue()) < 25);
      await editor.getByRole('textbox', { name: 'Hex color' }).fill('#123abc');
      await editor.getByRole('button', { name: 'Save', exact: true }).tap();
      await picker.locator('[data-color="#123abc"]').tap();
      await chooseColor();
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#123abc');
      await picker.locator('[data-color="#123abc"]').click({ delay: 580 });
      await editor.getByRole('button', { name: 'Default #43a047', exact: true }).tap();
      assert.equal(await editor.getByRole('textbox', { name: 'Hex color' }).inputValue(), '#43a047');
      await editor.getByRole('button', { name: 'Save', exact: true }).tap();
      assert.equal(await picker.locator('[data-color="#43a047"]').count(), 1);
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#123abc');
      await preview.evaluate(() => document.getElementById('tbBack').click());
      assert.equal(await picker.isVisible(), false);
      assert.equal(await props.isVisible(), true);
      await props.getByRole('button', { name: 'Cancel', exact: true }).tap();
      assert.equal(await preview.evaluate(() => nodes[0].background.color), '#e3f2fd');

      await open();
      await props.getByRole('combobox', { name: 'Pill shape' }).selectOption('ellipse');
      await props.getByRole('checkbox', { name: 'Frame shadow' }).check();
      await chooseColor();
      await picker.locator('[data-color="#fce4ec"]').tap();
      await props.getByRole('combobox', { name: 'Pattern' }).selectOption('grid');
      await props.getByRole('tab', { name: 'Layout' }).tap();
      await props.getByRole('combobox', { name: 'Content block layout' }).selectOption('absolute');
      await props.getByRole('tab', { name: 'Data' }).tap();
      const variable = props.getByRole('textbox', { name: 'Variable name' });
      await variable.fill('$demo');
      assert.equal(await variable.evaluate(field => field.validity.valid), false);
      await variable.fill('demo');
      await props.getByRole('tab', { name: 'Tasks' }).tap();
      await props.getByRole('checkbox', { name: 'Enable checkbox' }).check();
      await props.getByRole('button', { name: 'Apply', exact: true }).tap();
      const saved = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const node = nodes[0];
        return [node.pillShape, node.frameShadow, node.background.color, node.background.pattern,
          node.layoutMode, node.name, node.checkEnabled, loadPalette()[4]];
      });
      assert.deepEqual(saved, ['ellipse', true, '#fce4ec',
        'linear-gradient(#ddd 1px, transparent 1px), linear-gradient(90deg, #ddd 1px, transparent 1px)',
        'absolute', 'demo', true, '#43a047']);
    } finally {
      await preview.close();
    }
  });

  test('pill colors inherit independently, preserve inline text color, and survive JMM import', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 4, nodes: [
          { id: 9750, titleHtml: 'Parent' },
          { id: 9751, parentId: 9750, titleHtml: 'Child <span style="color: #43a047">accent</span>' },
          { id: 9752, parentId: 9751, titleHtml: 'Grandchild', pillShape: 'underline' },
          { id: 9753, parentId: 9750, titleHtml: 'Other branch' }
        ] });
      });
      const props = preview.getByRole('dialog', { name: 'Node properties' });
      const palette = preview.getByRole('dialog', { name: 'Choose color' });
      const open = id => preview.evaluate(id => showNodeSettings(nodes.find(node => node.id === id)), id);
      const mode = label => props.getByRole('combobox', { name: label, exact: true });
      const apply = () => props.getByRole('button', { name: 'Apply', exact: true }).tap();
      const choose = async (label, color) => {
        await props.getByRole('button', { name: 'Choose ' + label.toLowerCase(), exact: true }).tap();
        await palette.locator('[data-color="' + color + '"]').tap();
        await palette.waitFor({ state: 'detached' });
        assert.equal(await mode(label).inputValue(), 'custom');
      };
      const styles = () => preview.evaluate(() => nodes.map(node => {
        const pill = node.el.querySelector(':scope > .titlebar');
        const title = pill.querySelector('.title');
        const style = getComputedStyle(pill);
        const inline = title.querySelector('span');
        return [style.borderBottomColor, style.backgroundColor, getComputedStyle(title).color,
          inline ? getComputedStyle(inline).color : null];
      }));
      const initial = await styles();
      assert.notEqual(initial[0][0], initial[1][0], 'The existing depth palette remains visible');
      await open(9750);
      assert.equal(await mode('Pill color').inputValue(), 'auto');
      await mode('Pill color').selectOption('custom');
      await choose('Pill color', '#e53935');
      await choose('Pill background color', '#fff9c4');
      await choose('Pill text color', '#8e24aa');
      await apply();
      const parentColors = ['rgb(229, 57, 53)', 'rgb(255, 249, 196)', 'rgb(142, 36, 170)'];
      const accent = 'rgb(67, 160, 71)';
      assert.deepEqual(await styles(), [
        [...parentColors, null], [...parentColors, accent], [...parentColors, null], [...parentColors, null]
      ]);
      await open(9751);
      await choose('Pill background color', '#e3f2fd');
      await apply();
      const childColors = [parentColors[0], 'rgb(227, 242, 253)', parentColors[2]];
      const customized = [
        [...parentColors, null], [...childColors, accent], [...childColors, null], [...parentColors, null]
      ];
      assert.deepEqual(await styles(), customized);
      await preview.evaluate(() => {
        const child = nodes[1];
        selectAndPan(child);
        openTiptapEditor(child, 'title');
      });
      const edit = preview.locator('.node.editing > .titlebar > .title .ProseMirror');
      assert.equal(await edit.evaluate(el => getComputedStyle(el).color), parentColors[2]);
      assert.equal(await edit.getByText('accent', { exact: true }).evaluate(el => getComputedStyle(el).color), accent);
      await preview.locator('#tbDone').tap();
      await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        select(null);
      });
      assert.deepEqual(await styles(), customized);
      await open(9751);
      await mode('Pill background color').selectOption('auto');
      await apply();
      assert.deepEqual(await styles(), [
        [...parentColors, null], [...parentColors, accent], [...parentColors, null], [...parentColors, null]
      ]);
    } finally {
      await preview.close();
    }
  });

  test('highlighter previews its color, thickness and opacity and saves them with each stroke', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 620 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Ink widths', nodes: [
          { id: 7757, titleHtml: 'Note', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      const draw = async y => {
        const bounds = await preview.locator('#inkOverlay').boundingBox();
        await preview.mouse.move(bounds.x + 25, bounds.y + y);
        await preview.mouse.down();
        await preview.mouse.move(bounds.x + 109, bounds.y + y, { steps: 8 });
        await preview.mouse.up();
      };
      const hi = preview.locator('#tbHighlighter');
      const pen = preview.locator('#tbPen');
      const settings = preview.getByRole('group', { name: 'Highlighter settings' });
      const width = settings.getByRole('slider', { name: 'Thickness' });
      const opacity = settings.getByRole('slider', { name: 'Opacity' });
      const thicknessPresets = settings.getByRole('group', { name: 'Thickness presets' });
      const opacityPresets = settings.getByRole('group', { name: 'Opacity presets' });
      const sample = settings.getByRole('img', { name: 'Highlighter stroke preview' }).locator('path').last();
      const style = () => sample.evaluate(el => ['stroke-width', 'stroke-opacity', 'stroke'].map(key => el.getAttribute(key)));
      await hi.tap();
      assert.equal(await hi.getAttribute('aria-pressed'), 'true');
      assert.equal(await settings.isVisible(), false);
      await hi.tap();
      assert.equal(await settings.getByRole('button', { name: 'Highlighter color #fdd835' }).isVisible(), true);
      assert.equal(await settings.getByRole('button', { name: '#fdd835', exact: true }).getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await style(), ['14', '0.2', '#fdd835']);
      assert.equal(await thicknessPresets.getByRole('button', { pressed: true }).textContent(), '14 px');
      assert.equal(await opacityPresets.getByRole('button', { pressed: true }).textContent(), '20%');
      await hi.tap();
      await draw(40);
      await hi.tap();
      const slider = await width.boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const thumb = { x: slider.x + slider.width * 0.28, y: slider.y + slider.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [thumb] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...thumb, x: thumb.x + slider.width * 0.33 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.ok(Number(await width.inputValue()) > 14);
      for (const [presets, slider, values, unit, attribute, factor] of [
        [thicknessPresets, width, [8, 14, 24], ' px', 'stroke-width', 1],
        [opacityPresets, opacity, [10, 20, 40], '%', 'stroke-opacity', 100]
      ]) {
        for (const value of values) {
          const button = presets.getByRole('button', { name: value + unit, exact: true });
          await button.tap();
          assert.equal(await slider.inputValue(), String(value));
          assert.equal(await sample.getAttribute(attribute), String(value / factor));
          assert.equal(await presets.getByRole('button', { pressed: true }).textContent(), value + unit);
        }
      }
      await width.fill('19');
      assert.equal(await thicknessPresets.getByRole('button', { pressed: true }).count(), 0);
      await width.fill('24');
      assert.equal(await thicknessPresets.getByRole('button', { pressed: true }).textContent(), '24 px');
      await opacity.fill('42');
      assert.equal(await opacityPresets.getByRole('button', { pressed: true }).count(), 0);
      await settings.getByRole('button', { name: 'Highlighter color #fdd835' }).tap();
      await preview.getByRole('dialog', { name: 'Choose color' }).getByRole('button', { name: '#e3f2fd', exact: true }).tap();
      assert.deepEqual(await style(), ['24', '0.42', '#e3f2fd']);
      const swatch = settings.getByRole('button', { name: '#43a047', exact: true });
      await swatch.tap();
      assert.equal(await swatch.getAttribute('aria-pressed'), 'true');
      assert.equal(await opacity.getAttribute('aria-valuetext'), '42%');
      assert.deepEqual(await style(), ['24', '0.42', '#43a047']);
      await hi.tap();
      await draw(85);
      await pen.tap();
      const penSettings = preview.getByRole('group', { name: 'Pen settings' });
      assert.equal(await penSettings.isVisible(), false);
      await pen.tap();
      await penSettings.getByRole('button', { name: '4 px', exact: true }).tap();
      await pen.tap();
      await draw(115);
      await hi.tap();
      assert.equal(await settings.isVisible(), false);
      assert.deepEqual(await preview.evaluate(() => [annotationWidth('highlighter'), annotationOpacity('highlighter'), annotationColor('highlighter')]),
        [24, 0.42, '#43a047']);
      await hi.tap();
      assert.equal(await swatch.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await style(), ['24', '0.42', '#43a047']);
      await hi.tap();
      await draw(150);
      await hi.tap();
      await opacity.fill('0');
      await hi.tap();
      await draw(190);
      const strokes = [['hi', 14, 0.2, '#fdd835'], ['hi', 24, 0.42, '#43a047'], ['pen', 4, 1, '#ffeb3b'],
        ['hi', 24, 0.42, '#43a047'], ['hi', 24, 0, '#43a047']];
      const readStrokes = () => preview.evaluate(() => inkOverlay.strokes.map(stroke =>
        [stroke.tool, stroke.width, stroke.alpha, stroke.color.toLowerCase()]));
      assert.deepEqual(await readStrokes(), strokes);
      const thickness = await preview.evaluate(() => {
        const image = inkOverlay.hiCtx.getImageData(60, 65, 1, 40);
        return image.data.filter((value, index) => index % 4 === 3 && value > 0).length;
      });
      assert.ok(thickness >= 23 && thickness <= 25, 'Live thickness matches the selected highlighter width');
      const savedStrokes = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        return loadInk(nodes[0], nodes[0].bodyHtml).map(stroke =>
          [stroke.tool, stroke.width, stroke.alpha, stroke.color.toLowerCase()]);
      });
      assert.deepEqual(savedStrokes, strokes);
    } finally {
      await preview.close();
    }
  });

  test('pen sliders and presets preview the selected style and apply to saved ink', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 660 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7758, titleHtml: 'Pen settings', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      const pen = preview.locator('#tbPen');
      await pen.tap();
      const settings = preview.getByRole('group', { name: 'Pen settings' });
      const width = settings.getByRole('slider', { name: 'Thickness' });
      const opacity = settings.getByRole('slider', { name: 'Opacity' });
      const sample = settings.getByRole('img', { name: 'Pen stroke preview' });
      const snapshot = () => sample.evaluate(canvas => canvas.toDataURL());
      assert.equal(await width.inputValue(), '3');
      assert.equal(await opacity.inputValue(), '100');
      assert.ok(await settings.getByRole('button', { name: 'Pen color #ffeb3b' }).isVisible());
      const initial = await snapshot();
      for (const [label, slider, presets] of [
        ['Thickness', width, [['1 px', '1'], ['2 px', '2'], ['4 px', '4']]],
        ['Opacity', opacity, [['100%', '100'], ['25%', '25'], ['50%', '50']]]
      ]) {
        const group = settings.getByRole('group', { name: label + ' presets' });
        for (const [name, value] of presets) {
          await group.getByRole('button', { name, exact: true }).tap();
          assert.equal(await slider.inputValue(), value);
          assert.equal(await group.getByRole('button', { pressed: true }).textContent(), name);
        }
      }
      assert.notEqual(await snapshot(), initial);
      await width.fill('7');
      await opacity.fill('58');
      assert.equal(await settings.getByRole('group', { name: 'Thickness presets' }).getByRole('button', { pressed: true }).count(), 0);
      assert.equal(await opacity.getAttribute('aria-valuetext'), '58%');
      const swatch = settings.getByRole('button', { name: '#1e88e5', exact: true });
      await swatch.tap();
      assert.equal(await swatch.getAttribute('aria-pressed'), 'true');
      const ballpoint = await snapshot();
      await settings.getByRole('button', { name: 'Marker', exact: true }).tap();
      assert.notEqual(await snapshot(), ballpoint);
      const solid = await snapshot();
      await settings.getByRole('button', { name: 'Dashed', exact: true }).tap();
      assert.notEqual(await snapshot(), solid);
      await pen.tap();
      const bounds = await preview.locator('#inkOverlay').boundingBox();
      await preview.mouse.move(bounds.x + 25, bounds.y + 40);
      await preview.mouse.down();
      await preview.mouse.move(bounds.x + 109, bounds.y + 40, { steps: 8 });
      await preview.mouse.up();
      assert.deepEqual(await preview.evaluate(() => {
        const { color, width, alpha, dash, penStyle } = inkOverlay.strokes[0];
        return [color, width, alpha, dash, penStyle];
      }), ['#1e88e5', 7, 0.58, '4', 'marker']);
      await pen.tap();
      assert.equal(await opacity.inputValue(), '58');
      assert.equal(await settings.getByRole('button', { name: 'Marker', exact: true }).getAttribute('aria-pressed'), 'true');
      const saved = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const [stroke] = loadInk(nodes[0], nodes[0].bodyHtml);
        return [stroke.color, stroke.width, stroke.alpha, stroke.dash];
      });
      assert.deepEqual(saved, ['#1e88e5', 7, 0.58, '4']);
    } finally {
      await preview.close();
    }
  });

  test('Arrow presets and options update the preview and survive a JMM round trip', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 760 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7759, titleHtml: 'Arrows', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      const shapes = preview.locator('#tbShapes');
      const picker = preview.getByRole('group', { name: 'Drawing shapes' });
      const arrow = picker.getByRole('button', { name: 'Arrow', exact: true });
      const settings = preview.getByRole('group', { name: 'Arrow settings' });
      await shapes.tap();
      assert.equal(await picker.isVisible(), false);
      await shapes.tap();
      await arrow.tap();
      assert.equal(await settings.isVisible(), false);
      assert.equal(await picker.isVisible(), false);
      await shapes.tap();
      await arrow.tap();
      const width = settings.getByRole('slider', { name: 'Thickness' });
      const opacity = settings.getByRole('slider', { name: 'Opacity' });
      const sample = settings.getByRole('img', { name: 'Arrow stroke preview' });
      const snapshot = () => sample.evaluate(canvas => canvas.toDataURL());
      assert.equal(await width.inputValue(), '2');
      assert.equal(await opacity.inputValue(), '100');
      assert.ok(await settings.getByRole('button', { name: 'Arrow color #ffeb3b' }).isVisible());
      for (const [label, slider, presets] of [
        ['Thickness', width, [['1 px', '1'], ['2 px', '2'], ['4 px', '4']]],
        ['Opacity', opacity, [['25%', '25'], ['50%', '50'], ['100%', '100']]]
      ]) {
        const group = settings.getByRole('group', { name: label + ' presets' });
        for (const [name, value] of presets) {
          await group.getByRole('button', { name, exact: true }).tap();
          assert.equal(await slider.inputValue(), value);
          assert.equal(await group.getByRole('button', { pressed: true }).textContent(), name);
        }
      }
      await width.fill('7');
      await opacity.fill('58');
      const swatch = settings.getByRole('button', { name: '#1e88e5', exact: true });
      await swatch.tap();
      assert.equal(await swatch.getAttribute('aria-pressed'), 'true');
      for (const [groupName, name] of [
        ['Head', 'Circle'], ['Direction', 'Up'], ['Direction', 'Both'], ['Line', 'Dashed'], ['Fill', 'Hatch'], ['Fill', 'Solid']
      ]) {
        const before = await snapshot();
        const button = settings.getByRole('group', { name: groupName, exact: true }).getByRole('button', { name, exact: true });
        await button.tap();
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
        assert.notEqual(await snapshot(), before, `${groupName} updates the live preview`);
      }
      await preview.locator('#tbPen').tap();
      await shapes.tap();
      assert.equal(await picker.isVisible(), false);
      assert.equal(await settings.isVisible(), false);
      const bounds = await preview.locator('#inkOverlay').boundingBox();
      await preview.mouse.move(bounds.x + 25, bounds.y + 85);
      await preview.mouse.down();
      await preview.mouse.move(bounds.x + 150, bounds.y + 40, { steps: 8 });
      await preview.mouse.up();
      const readStyle = ({ shape, color, width, alpha, dash, arrowHead, arrowDir, arrowFill }) =>
        [shape, color, width, alpha, dash, arrowHead, arrowDir, arrowFill];
      const live = await preview.evaluate(() => inkOverlay.strokes[0]);
      assert.deepEqual(readStyle(live), ['arrow', '#1e88e5', 7, 0.58, '4 3', 'circle', 'both', 'solid']);
      const reloaded = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        return loadInk(nodes[0], nodes[0].bodyHtml);
      });
      assert.equal(reloaded.length, 1);
      assert.deepEqual(readStyle(reloaded[0]), readStyle(live));
      assert.deepEqual(reloaded[0].pts, [live.pts[0], live.pts.at(-1)]);
      const savedArrow = preview.locator('svg.body-ink > g[data-shape="arrow"]').first();
      assert.equal(await savedArrow.locator('ellipse[fill="#1e88e5"]').count(), 2);
      assert.equal(await savedArrow.locator('line').getAttribute('stroke-dasharray'), '4 3');
    } finally {
      await preview.close();
    }
  });

  test('a convex cloud encloses the whole branch and contracts when folded', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 800 }, reducedMotion: 'reduce' });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        const project = nodes.find(node => noteText(node.titleHtml) === 'Project Alpha');
        select(project);
        panToNodeInstant(project);
        showNodeSettings(project);
      });
      await preview.getByLabel('Cloud around branch').check();
      await preview.getByRole('button', { name: 'Apply', exact: true }).click();
      const outline = preview.locator('#clouds > path');
      const checkCloud = () => outline.evaluate(path => {
        const branch = nodes.filter(node => node.el.isConnected && (node === selected || isDescendantOf(node, selected)));
        const uncovered = branch.filter(node => {
          const boxes = [{ x: node.x, y: node.y, width: nodeW(node), height: nodeH(node) }];
          if (node.type === 'board') boxes.push(boardFrameRect(node));
          return boxes.some(({ x, y, width, height }) => [[x, y], [x + width, y],
            [x + width, y + height], [x, y + height]].some(([px, py]) => !path.isPointInFill(new DOMPoint(px, py))));
        });
        return { width: path.getBBox().width, count: branch.length, uncovered: uncovered.map(node => node.text) };
      });
      const expanded = await checkCloud();
      assert.ok(expanded.count > 1);
      assert.deepEqual(expanded.uncovered, []);
      await preview.locator('.node.selected > .fold').click();
      const folded = await checkCloud();
      assert.equal(folded.count, 1);
      assert.deepEqual(folded.uncovered, []);
      assert.ok(folded.width < expanded.width);
      await preview.locator('.node.selected > .fold').click();
      assert.deepEqual((await checkCloud()).uncovered, []);
    } finally {
      await preview.close();
    }
  });

  test('node properties apply cloud colors and retain them in a JMM archive', async () => {
    const preview = await browser.newPage({ viewport: { width: 390, height: 640 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Cloud colors', nodes: [
        { id: 7758, titleHtml: 'Root' },
        { id: 7759, parentId: 7758, titleHtml: 'Branch', background: { type: 'color', color: '#ffffff' } },
        { id: 7760, parentId: 7759, titleHtml: 'Child' }
      ] }));
      const open = () => preview.evaluate(() => showNodeSettings(nodes[1]));
      const props = preview.getByRole('dialog', { name: 'Node properties' });
      const picker = preview.getByRole('dialog', { name: 'Choose color' });
      const cloud = props.getByRole('checkbox', { name: 'Cloud around branch' });
      const fillButton = props.getByRole('button', { name: 'Cloud background', exact: true });
      const lineButton = props.getByRole('button', { name: 'Cloud line color', exact: true });
      const outline = preview.locator('#clouds > path');
      const readColors = async () => [await outline.getAttribute('fill'), await outline.getAttribute('stroke')];
      const pick = color => picker.getByRole('button', { name: color, exact: true }).tap();

      await open();
      assert.equal(await fillButton.isVisible(), false);
      assert.equal(await lineButton.isVisible(), false);
      await cloud.check();
      await fillButton.tap();
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#90caf9');
      await pick('#e53935');
      await lineButton.tap();
      await pick('#1e88e5');
      assert.equal(await outline.count(), 0);
      await props.getByRole('button', { name: 'Apply', exact: true }).tap();
      const expected = ['rgba(229,57,53,0.18)', '#1e88e5'];
      assert.deepEqual(await readColors(), expected);

      await preview.evaluate(() => {
        MindMap.prepareNativeJmm();
        const archive = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(archive);
        MindMap.stageNativeJmm('Cloud colors.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('JMM did not reopen');
      });
      assert.deepEqual(await readColors(), expected);
      assert.equal(await preview.evaluate(() => nodes[1].background.color), '#ffffff');
      await open();
      await lineButton.tap();
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-color'), '#1e88e5');
      await pick('#43a047');
      await props.getByRole('button', { name: 'Cancel', exact: true }).tap();
      assert.deepEqual(await readColors(), expected);
    } finally {
      await preview.close();
    }
  });

  test('cloud controls appear for branch selections and bare cloud taps', async () => {
    const preview = await browser.newPage({ viewport: { width: 960, height: 700 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Cloud selection', nodes: [
          { id: 7761, titleHtml: 'Root', x: 300, y: 300 },
          { id: 7762, parentId: 7761, titleHtml: 'Cloud branch', x: 480, y: 300, cloud: { shape: 'rect' } },
          { id: 7763, parentId: 7762, titleHtml: 'Inside cloud', x: 650, y: 300 },
          { id: 7764, titleHtml: 'Distant note', x: 1700, y: 300 }
        ] });
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: 520, centerY: 360 });
      });
      const dots = preview.getByRole('button', { name: 'Cloud options' });
      const inside = preview.locator('.title').getByText('Inside cloud', { exact: true });
      const root = preview.locator('.title').getByText('Root', { exact: true });
      const outline = preview.locator('#clouds > path');
      assert.equal(await dots.isVisible(), false);
      await inside.tap();
      assert.equal(await dots.isVisible(), true);
      assert.equal(await preview.locator('.cloud-selected').count(), 0);
      await root.tap();
      assert.equal(await dots.isVisible(), false);

      const box = await outline.boundingBox();
      await preview.touchscreen.tap(box.x + box.width / 2, box.y + 10);
      assert.equal(await dots.isVisible(), true);
      assert.equal(await preview.locator('.node.selected').count(), 0);
      assert.equal(await outline.evaluate(path => getComputedStyle(path).strokeWidth), '4px');
      await dots.tap();
      assert.equal(await preview.locator('#menu').getByRole('button', { name: 'Border color' }).isVisible(), true);
      await preview.touchscreen.tap(60, 620);
      assert.equal(await dots.isVisible(), false);
      assert.equal(await preview.locator('.cloud-selected').count(), 0);

      const before = await preview.evaluate(() => canvas.scrollLeft);
      await preview.mouse.move(box.x + box.width / 2, box.y + 10);
      await preview.mouse.down();
      await preview.mouse.move(box.x + box.width / 2 - 45, box.y + 10, { steps: 4 });
      await preview.mouse.up();
      assert.ok(await preview.evaluate(() => canvas.scrollLeft) > before);
      assert.equal(await dots.isVisible(), false);
    } finally {
      await preview.close();
    }
  });

  test('shape recognition accepts rough outlines and leaves open or tangled strokes freehand', async () => {
    const actual = await page.evaluate(() => {
      const trace = vertices => vertices.slice(1).flatMap(([x, y], i) => {
        const [sx, sy] = vertices[i];
        return Array.from({ length: 9 }, (_, j) => [
          sx + (x - sx) * j / 9 + Math.sin(i + j) * 1.2,
          sy + (y - sy) * j / 9 + Math.cos(i + j) * 1.2
        ]);
      }).concat([vertices.at(-1)]);
      const loop = (fn, span = 2 * Math.PI) => Array.from({ length: 65 }, (_, i) => fn(span * i / 64));
      const samples = {
        line: trace([[6, 56], [105, 16]]),
        rect: trace([[12, 12], [120, 15], [116, 84], [10, 78], [13, 16]]),
        triangle: trace([[62, 4], [125, 94], [5, 90], [61, 7]]),
        diamond: trace([[60, 6], [118, 51], [59, 97], [8, 52], [58, 8]]),
        circle: loop(t => [57 + 45 * Math.cos(t) + 2 * Math.sin(5 * t), 62 + 42 * Math.sin(t)]),
        rotated: loop(t => [72 + 56 * Math.cos(t) * .8 - 27 * Math.sin(t) * .6,
          70 + 56 * Math.cos(t) * .6 + 27 * Math.sin(t) * .8]),
        hook: trace([[15, 4], [15, 73], [40, 89], [70, 64]]),
        arc: loop(t => [60 + 45 * Math.cos(t), 60 + 43 * Math.sin(t)], 1.4 * Math.PI),
        scribble: loop(t => [60 + 48 * Math.sin(t), 60 + 40 * Math.sin(2 * t)])
      };
      return Object.fromEntries(Object.entries(samples).map(([shape, points]) => [shape, recognizeGeometry(points)?.type ?? null]));
    });
    assert.deepEqual(actual, { line: 'line', rect: 'rect', triangle: 'triangle', diamond: 'diamond',
      circle: 'circle', rotated: 'circle', hook: null, arc: null, scribble: null });
  });

  test('ink eraser clips both tools, removes whole objects, and retains cuts in JMM', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7760, titleHtml: 'Ink eraser', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }] });
        select(nodes[0]); panToNodeInstant(nodes[0]); openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      const bounds = await preview.locator('#inkOverlay').boundingBox();
      const drag = async (x, y, toX, toY) => {
        await preview.mouse.move(bounds.x + x, bounds.y + y);
        await preview.mouse.down();
        await preview.mouse.move(bounds.x + toX, bounds.y + toY, { steps: 9 });
        await preview.mouse.up();
      };
      const alpha = () => preview.evaluate(() => [inkOverlay.penCtx, inkOverlay.hiCtx].map((ctx, i) =>
        [55, 100, 155].map(x => ctx.getImageData(x, i ? 100 : 50, 1, 1).data[3])));
      await preview.locator('#tbPen').tap();
      await preview.locator('#tbPen').tap();
      await drag(25, 50, 190, 50);
      await preview.locator('#tbHighlighter').tap();
      await drag(25, 100, 190, 100);
      const original = await alpha();
      assert.ok(original.flat().every(value => value > 0));
      const eraser = preview.locator('#tbEraser');
      const settings = preview.getByRole('group', { name: 'Eraser settings' });
      await eraser.tap();
      assert.equal(await settings.isVisible(), false);
      await eraser.tap();
      await settings.getByRole('button', { name: 'Square', exact: true }).tap();
      await settings.getByRole('button', { name: '32 px', exact: true }).tap();
      assert.equal(await settings.getByRole('slider', { name: 'Size' }).inputValue(), '32');
      await eraser.tap();
      await drag(100, 25, 100, 135);
      const clipped = await alpha();
      assert.deepEqual(clipped, original.map(([left, , right]) => [left, 0, right]));
      await preview.locator('#tbUndo').tap();
      assert.deepEqual(await alpha(), original);
      await preview.locator('#tbRedo').tap();
      assert.deepEqual(await alpha(), clipped);

      await eraser.tap();
      await settings.getByRole('button', { name: 'Round', exact: true }).tap();
      await settings.getByRole('button', { name: 'Whole object', exact: true }).tap();
      await settings.getByRole('slider', { name: 'Size' }).fill('8');
      await eraser.tap();
      await preview.mouse.click(bounds.x + 55, bounds.y + 50);
      assert.deepEqual(await alpha(), [[0, 0, 0], clipped[1]]);
      const persisted = await preview.evaluate(async () => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const [remaining] = loadInk(nodes[0], nodes[0].bodyHtml);
        const markup = document.createElement('template');
        markup.innerHTML = nodes[0].bodyHtml;
        const svg = markup.content.querySelector('svg.body-ink');
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
        await img.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(img, 0, 0);
        return { tool: remaining.tool, tip: remaining.erasures[0].tip,
          alpha: [55, 100, 155].map(x => ctx.getImageData(x, 100, 1, 1).data[3]) };
      });
      assert.equal(persisted.tool, 'hi');
      assert.equal(persisted.tip, 'square');
      assert.ok(persisted.alpha[0] > 0 && persisted.alpha[1] === 0 && persisted.alpha[2] > 0);
    } finally {
      await preview.close();
    }
  });

  test('continuing an ink shape hold selects it and enables move, resize and rotation', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7761, titleHtml: 'Ink shape', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 350, bodyH: 230 }] });
        select(nodes[0]); panToNodeInstant(nodes[0]); openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('#editAnnotate').tap();
      await preview.locator('#tbPen').tap();
      await preview.locator('#tbPen').tap();
      const bounds = await preview.locator('#inkOverlay').boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, x, y) => touch.send('Input.dispatchTouchEvent', { type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: bounds.x + x, y: bounds.y + y }] });
      await send('touchStart', 65, 85);
      for (let x = 75; x <= 175; x += 10) await send('touchMove', x, 85);
      await preview.waitForFunction(() => inkOverlay.strokes[0]?.shape === 'line');
      await preview.waitForFunction(() => selectedStrokes[0] === inkOverlay.strokes[0]);
      const read = () => preview.evaluate(() => ({ points: inkOverlay.strokes[0].pts, angle: inkOverlay.strokes[0].rotation || 0 }));
      const before = await read();
      await send('touchMove', 210, 110);
      await send('touchEnd');
      const moved = await read();
      assert.ok(moved.points[0][0] >= before.points[0][0] + 33 && moved.points[0][1] >= before.points[0][1] + 23);

      const handle = index => preview.evaluate(index => {
        const frame = inkSelectionFrame();
        return rotateInkPoint(index === null ? frame.rotateHandle : frame.corners[index], frame.center, frame.angle);
      }, index);
      const handleDrag = async ([x, y], [toX, toY]) => {
        await preview.mouse.move(bounds.x + x, bounds.y + y);
        await preview.mouse.down();
        await preview.mouse.move(bounds.x + toX, bounds.y + toY, { steps: 6 });
        await preview.mouse.up();
      };
      const length = ({ points: [start, end] }) => Math.hypot(end[0] - start[0], end[1] - start[1]);
      // On a thin line the upper and lower grips share part of their touch targets.
      const lowerRight = await handle(3);
      await send('touchStart', ...lowerRight);
      await send('touchMove', lowerRight[0], lowerRight[1] - 38);
      await send('touchEnd');
      const shrunk = await read();
      assert.ok(length(shrunk) < length(moved) - 1, 'Dragging the lower corner inward should shrink the line');
      const corner = await handle(3);
      await handleDrag(corner, [corner[0] + 35, corner[1]]);
      const resized = await read();
      assert.ok(length(resized) > length(shrunk) + 25);
      const right = await handle(3);
      await handleDrag(right, [right[0] - 28, right[1]]);
      assert.ok(length(await read()) < length(resized) - 20);
      const rotate = await handle(null);
      const center = await preview.evaluate(() => inkSelectionFrame().center);
      await handleDrag(rotate, [center[0] + 20, center[1]]);
      assert.ok(Math.abs((await read()).angle - Math.PI / 2) < 0.2);
      await preview.locator('#tbUndo').tap();
      assert.equal((await read()).angle, 0);
      await preview.locator('#tbRedo').tap();
      const savedRotation = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        return loadInk(nodes[0], nodes[0].bodyHtml)[0].rotation;
      });
      assert.ok(Math.abs(savedRotation - Math.PI / 2) < 0.2);
    } finally {
      await preview.close();
    }
  });

  test('touch resizing changes an ink shape width and height independently', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7762, titleHtml: 'Ink canvas', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 300 }] });
        select(nodes[0]); panToNodeInstant(nodes[0]); setEditorAnnotate(true);
      });
      const touch = await preview.context().newCDPSession(preview);
      const send = async (type, point) => {
        const touchPoints = point ? [await preview.evaluate(([x, y]) => {
          const rect = inkOverlay.pen.getBoundingClientRect();
          const point = new DOMMatrix(inkOverlay.canvasTransform || undefined).transformPoint({ x, y });
          return { x: rect.left + point.x * rect.width / inkOverlay.pen.width, y: rect.top + point.y * rect.height / inkOverlay.pen.height };
        }, point)] : [];
        await touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      };
      await send('touchStart', [60, 65]);
      for (const point of [[80, 65], [100, 65], [120, 65], [140, 65], [160, 65], [180, 65], [180, 86], [180, 106],
        [180, 126], [180, 146], [180, 165], [160, 165], [140, 165], [120, 165], [100, 165], [80, 165], [60, 165],
        [60, 145], [60, 125], [60, 105], [60, 85], [60, 65]]) await send('touchMove', point);
      await preview.waitForFunction(() => selectedStrokes[0]?.shape === 'rect');
      await send('touchEnd');

      const read = () => preview.evaluate(() => {
        const { box, center, angle, corners } = inkSelectionFrame();
        return { size: [box.maxX - box.minX, box.maxY - box.minY],
          corners: corners.map(point => rotateInkPoint(point, center, angle)) };
      });
      const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1.5, `${message} (got ${actual}, expected ${expected})`);
      const before = await read();
      const [x, y] = before.corners[3];
      await send('touchStart', [x, y]);
      await send('touchMove', [x - 28, y + 42]);
      const mixed = await read();
      near(mixed.size[0], before.size[0] - 28, 'Dragging inward should shrink the width even as the height grows');
      near(mixed.size[1], before.size[1] + 42, 'Dragging down should increase the height');
      await send('touchMove', [x - 36, y - 24]);
      await send('touchEnd');
      const shrunk = await read();
      near(shrunk.size[0], before.size[0] - 36, 'The width should shrink');
      near(shrunk.size[1], before.size[1] - 24, 'The height should shrink');
      near(shrunk.corners[0][0], before.corners[0][0], 'The opposite grip should keep its x position');
      near(shrunk.corners[0][1], before.corners[0][1], 'The opposite grip should keep its y position');
      await preview.locator('#tbUndo').tap();
      assert.deepEqual(await read(), before);
      await preview.locator('#tbRedo').tap();
      assert.deepEqual(await read(), shrunk);

      // Check the other corner on a rotated ellipse with a cut across its top edge.
      const ellipse = await preview.evaluate(() => {
        const bounds = { minX: 70, minY: 75, maxX: 210, maxY: 175 };
        const rotation = Math.PI / 6;
        const center = [140, 125];
        const cut = rotateInkPoint([140, 75], center, rotation);
        const stroke = { shape: 'circle', tool: 'pen', color: '#003477', width: 4, bounds, rotation,
          pts: [[70, 75], [210, 175]], erasures: [{ tip: 'square', size: 16, pts: [cut] }] };
        inkOverlay.strokes = selectedStrokes = [stroke];
        redrawInk();
        const start = rotateInkPoint([66, 71], center, rotation);
        return { start, end: rotateInkPoint([94, 87], center, rotation) };
      });
      const rotatedBefore = await read();
      await send('touchStart', ellipse.start);
      await send('touchMove', ellipse.end);
      await send('touchEnd');
      const rotatedAfter = await read();
      near(rotatedAfter.size[0], 112, 'The rotated ellipse should shrink along its own width');
      near(rotatedAfter.size[1], 84, 'The rotated ellipse should shrink along its own height');
      near(rotatedAfter.corners[3][0], rotatedBefore.corners[3][0], 'The opposite rotated grip should keep its x position');
      near(rotatedAfter.corners[3][1], rotatedBefore.corners[3][1], 'The opposite rotated grip should keep its y position');
      const persisted = await preview.evaluate(async () => {
        setEditorAnnotate(false);
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const [stroke] = loadInk(nodes[0], nodes[0].bodyHtml);
        const { bounds, rotation } = stroke;
        const rx = (bounds.maxX - bounds.minX) / 2, ry = (bounds.maxY - bounds.minY) / 2;
        const center = [bounds.minX + rx, bounds.minY + ry];
        const template = document.createElement('template');
        template.innerHTML = nodes[0].bodyHtml;
        const svg = template.content.querySelector('svg.body-ink');
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
        await img.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(img, 0, 0);
        const alpha = t => {
          const [x, y] = rotateInkPoint([center[0] + rx * Math.sin(t), center[1] - ry * Math.cos(t)], center, rotation);
          return ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data[3];
        };
        return { width: rx * 2, height: ry * 2, rotation, erased: alpha(0), neighboringInk: alpha(0.5) };
      });
      near(persisted.width, rotatedAfter.size[0], 'The saved ellipse should keep its width');
      near(persisted.height, rotatedAfter.size[1], 'The saved ellipse should keep its height');
      assert.ok(Math.abs(persisted.rotation - Math.PI / 6) < 0.01);
      assert.equal(persisted.erased, 0);
      assert.ok(persisted.neighboringInk > 0);
    } finally {
      await preview.close();
    }
  });

  test('shapes picker tools follow the finger when the drawing drag reverses', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7764, titleHtml: 'Draw shapes', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 290 }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
      });
      const view = await preview.locator('#inkOverlay').boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, x, y) => touch.send('Input.dispatchTouchEvent', { type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: view.x + x, y: view.y + y }] });
      const read = () => preview.evaluate(() => {
        const stroke = inkOverlay.strokes.at(-1);
        return { shape: stroke.shape, bounds: strokeBounds(stroke) };
      });
      const final = [];
      const picker = preview.getByRole('group', { name: 'Drawing shapes' });
      await preview.getByRole('button', { name: 'Shapes', exact: true }).tap();
      for (const [name, shape, x, y] of [
        ['Rectangle', 'rect', 105, 105], ['Ellipse', 'circle', 230, 150], ['Diamond', 'diamond', 135, 190],
        ['Triangle', 'triangle', 200, 110], ['Circle', 'circle', 150, 200]
      ]) {
        await preview.getByRole('button', { name: 'Shapes', exact: true }).tap();
        await picker.getByRole('button', { name, exact: true }).tap();
        await send('touchStart', x, y);
        const { bounds: anchor } = await read();
        await send('touchMove', x + 90, y + 75);
        const expanded = await read();
        assert.equal(expanded.shape, shape);
        assert.ok(expanded.bounds.maxX - anchor.minX > 88);
        assert.ok(expanded.bounds.maxY - anchor.minY > 73);
        await send('touchMove', x + 30, y + 20);
        const smaller = await read();
        assert.ok(Math.abs(smaller.bounds.maxX - anchor.minX - 30) < 1, `${shape} should shrink as the horizontal drag reverses`);
        assert.ok(Math.abs(smaller.bounds.maxY - anchor.minY - (name === 'Circle' ? 30 : 20)) < 1, `${shape} should shrink as the vertical drag reverses`);
        await send('touchMove', x - 35, y - 28);
        const flipped = await read();
        assert.ok(Math.abs(flipped.bounds.minX - anchor.minX + 35) < 1);
        assert.ok(Math.abs(flipped.bounds.minY - anchor.minY + (name === 'Circle' ? 35 : 28)) < 1);
        assert.deepEqual([flipped.bounds.maxX, flipped.bounds.maxY], [anchor.minX, anchor.minY]);
        await send('touchEnd');
        assert.deepEqual(await read(), flipped);
        final.push(flipped);
      }
      const reopened = await preview.evaluate(() => {
        setEditorAnnotate(false);
        MindMap.prepareNativeJmm();
        const archive = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(archive);
        MindMap.stageNativeJmm('Draw shapes.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('JMM did not reopen');
        return loadInk(nodes[0], nodes[0].bodyHtml).map(({ shape, bounds }) => ({ shape, bounds }));
      });
      assert.deepEqual(reopened, final);
    } finally {
      await preview.close();
    }
  });

  test('long press offers ink clipboard actions over a selection and blank space', async () => {
    const preview = await browser.newPage({ viewport: { width: 650, height: 780 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7765, titleHtml: 'Ink clipboard', bodyType: 'canvas',
          rolledUp: false, bodyW: 350, bodyH: 295, bodyHtml: '<svg class="body-ink" width="350" height="295">' +
            '<polyline points="30,110 175,110" stroke="#1346aa" stroke-width="4"/></svg>' }] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        startCanvasAnnotation(nodes[0]);
      });
      const overlay = await preview.locator('#inkOverlay').boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const at = (x, y) => ({ x: overlay.x + x, y: overlay.y + y });
      const menu = preview.getByRole('group', { name: 'Ink clipboard' });
      const hold = async (x, y) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at(x, y)] });
        await menu.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      await preview.getByRole('button', { name: 'Rectangle Select', exact: true }).tap();
      const { x, y } = at(110, 110);
      await preview.touchscreen.tap(x, y);
      const pen = preview.locator('#tbPen');
      await pen.tap();
      const settings = preview.getByRole('group', { name: 'Pen settings' });
      await pen.tap();
      await settings.getByRole('button', { name: '#1e88e5', exact: true }).tap();
      await settings.getByRole('button', { name: 'Dashed', exact: true }).tap();
      await settings.getByRole('button', { name: 'Marker', exact: true }).tap();
      await pen.tap();
      assert.deepEqual(await preview.evaluate(() => selectedStrokes.map(({ color, dash, penStyle }) => [color, dash, penStyle])),
        [['#1e88e5', '4', 'marker']]);
      await hold(105, 110);
      await menu.getByRole('button', { name: 'Copy', exact: true }).tap();
      await hold(90, 205);
      assert.equal(await menu.getByRole('button', { name: 'Cut', exact: true }).isDisabled(), true);
      assert.equal(await menu.getByRole('button', { name: 'Copy', exact: true }).isDisabled(), true);
      await menu.getByRole('button', { name: 'Paste', exact: true }).tap();
      const positions = await preview.evaluate(() => inkOverlay.strokes.map(({ pts }) => pts[0].map(Math.round)));
      assert.deepEqual(positions, [[30, 110], [90, 205]]);
      await hold(125, 205);
      await menu.getByRole('button', { name: 'Cut', exact: true }).tap();
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 1);
      await preview.locator('#tbUndo').tap();
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 2);
      const savedStyles = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        return loadInk(nodes[0], nodes[0].bodyHtml).map(({ color, dash, penStyle }) => [color, dash, penStyle]);
      });
      assert.deepEqual(savedStyles, [['#1e88e5', '4', 'marker'], ['#1e88e5', '4', 'marker']]);
    } finally {
      await preview.close();
    }
  });

  test('the ink clipboard shares styled ink across tabs and reloads', async () => {
    const context = await browser.newContext({ viewport: { width: 650, height: 780 }, hasTouch: true });
    const styledInk = [{ pts: [[30, 110], [175, 110]], pressures: [0.2, 0.8],
      color: '#1e88e5', width: 7, dash: '4', penStyle: 'marker', alpha: 0.58, tool: 'pen' }];
    const openCanvas = async (tab, strokes = []) => {
      await tab.waitForFunction(() => initComplete);
      await tab.evaluate(ink => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7766, titleHtml: 'Shared ink clipboard', bodyType: 'canvas',
          rolledUp: false, bodyW: 350, bodyH: 295, bodyHtml: inkToSvg(ink, 350, 295) }] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        startCanvasAnnotation(nodes[0]);
      }, strokes);
      const { x, y } = await tab.locator('#inkOverlay').boundingBox();
      const touch = await context.newCDPSession(tab);
      const menu = tab.getByRole('group', { name: 'Ink clipboard' });
      const hold = async (offsetX, offsetY) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + offsetX, y: y + offsetY }] });
        await menu.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      return { x, y, menu, hold };
    };
    try {
      const source = await context.newPage();
      await source.goto(MAP_URL);
      const from = await openCanvas(source, styledInk);
      await source.getByRole('button', { name: 'Rectangle Select', exact: true }).tap();
      await source.touchscreen.tap(from.x + 110, from.y + 110);

      const target = await context.newPage();
      await target.goto(MAP_URL);
      const to = await openCanvas(target);
      await to.hold(90, 205);
      const paste = to.menu.getByRole('button', { name: 'Paste', exact: true });
      assert.equal(await paste.isDisabled(), true);

      await from.hold(105, 110);
      await from.menu.getByRole('button', { name: 'Copy', exact: true }).tap();
      await paste.tap();
      const readStyles = () => target.evaluate(() => inkOverlay.strokes.map(({ color, width, dash, penStyle, alpha, pressures }) =>
        [color, width, dash, penStyle, alpha, pressures]));
      const expected = [['#1e88e5', 7, '4', 'marker', 0.58, [0.2, 0.8]]];
      assert.deepEqual(await readStyles(), expected);

      await source.close();
      await target.reload();
      const reloaded = await openCanvas(target);
      assert.deepEqual(await readStyles(), []);
      await reloaded.hold(90, 205);
      await reloaded.menu.getByRole('button', { name: 'Paste', exact: true }).tap();
      assert.deepEqual(await readStyles(), expected);
    } finally {
      await context.close();
    }
  });

  test('annotation selection edits a whole stroke or just the ink inside the selection', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7765, titleHtml: 'Select ink', bodyType: 'canvas', rolledUp: false,
          bodyW: 350, bodyH: 295, bodyHtml: `<svg class="body-ink" width="350" height="295">
            <line x1="30" y1="110" x2="235" y2="110" stroke="#1346aa" stroke-width="4"/>
            <line x1="30" y1="170" x2="235" y2="170" stroke="#ad241f" stroke-width="4"/>
          </svg>` }] });
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
      });
      const view = await preview.locator('#inkOverlay').boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, point) => touch.send('Input.dispatchTouchEvent', { type,
        touchPoints: point ? [{ x: view.x + point[0], y: view.y + point[1] }] : [] });
      const draw = async (start, ...points) => {
        await send('touchStart', start);
        for (const point of points) await send('touchMove', point);
        await send('touchEnd');
      };
      const read = () => preview.evaluate(() => selectedStrokes.map(stroke => [stroke.color, stroke.width]));
      const previewAlpha = (x, y) => preview.evaluate(([x, y]) => inkOverlay.penCtx.getImageData(x, y, 1, 1).data[3], [x, y]);
      const settings = preview.getByRole('group', { name: 'Ink selection settings' });
      const actionsButton = preview.getByRole('button', { name: 'Selected ink', exact: true });
      const actions = preview.getByRole('group', { name: 'Selected ink actions' });
      const button = preview.locator('#tbSelect');
      const choose = async (tool, mode) => {
        if (await button.getAttribute('aria-pressed') === 'false') {
          await button.tap();
          assert.equal(await settings.isVisible(), false);
        }
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
        await button.tap();
        await settings.getByRole('button', { name: tool, exact: true }).tap();
        assert.equal(await button.getAttribute('aria-label'), tool + ' Select');
        assert.equal(await button.innerText(), tool);
        await settings.getByRole('button', { name: mode, exact: true }).tap();
      };
      await choose('Lasso', 'Whole object');
      await send('touchStart', [180, 145]);
      for (const point of [[210, 145], [210, 188], [180, 188]]) await send('touchMove', point);
      assert.ok(await previewAlpha(179, 158) > 180, 'The lasso border should close the active selection area');
      await send('touchEnd');
      assert.deepEqual(await read(), [['#ad241f', 4]]);
      await actionsButton.tap();
      await actions.getByRole('button', { name: '8 px', exact: true }).tap();
      assert.deepEqual(await read(), [['#ad241f', 8]]);
      await actions.getByRole('button', { name: 'Delete selected ink' }).tap();
      assert.deepEqual(await read(), []);
      await preview.locator('#tbUndo').tap();
      await preview.locator('#tbUndo').tap();
      await draw([115, 110]);
      assert.deepEqual(await read(), [['#1346aa', 4]]);

      await choose('Rectangle', 'Ink inside rectangle');
      await send('touchStart', [80, 85]);
      await send('touchMove', [185, 148]);
      await send('touchMove', [150, 130]);
      assert.ok(await previewAlpha(149, 95) > 180, 'The rectangle border should be visible during the drag');
      assert.ok(await previewAlpha(120, 95) > 0, 'A rectangular drag should tint the enclosed area');
      assert.equal(await previewAlpha(170, 95), 0, 'A rectangular drag should follow the current point instead of the trail');
      await send('touchEnd');
      assert.deepEqual(await read(), [['#1346aa', 4]]);
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 2, 'Making the selection alone should leave the ink intact');
      await draw([115, 110], [115, 210]);
      const pixels = () => preview.evaluate(() => {
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.canvas.width = 350;
        ctx.canvas.height = 295;
        for (const stroke of inkOverlay.strokes) paintInkStroke(ctx, stroke);
        return [[50, 110], [115, 110], [210, 110], [115, 210], [210, 210], [115, 170]]
          .map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[3] > 0);
      });
      const moved = [true, false, true, true, false, true];
      assert.deepEqual(await pixels(), moved);
      await preview.locator('#tbUndo').tap();
      assert.deepEqual(await pixels(), [true, true, true, false, false, true]);
      await preview.locator('#tbRedo').tap();
      assert.deepEqual(await pixels(), moved);
      await preview.evaluate(() => {
        setEditorAnnotate(false);
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
      });
      assert.deepEqual(await pixels(), moved);

      await choose('Brush', 'Ink under brush');
      await send('touchStart', [148, 148]);
      await send('touchMove', [148, 190]);
      assert.ok(await previewAlpha(136, 155) > 180, 'The brush border should follow the edge of the swept area');
      assert.ok(await previewAlpha(148, 155) < 100, 'The brush interior should stay translucent');
      await preview.evaluate(() => syncInkOverlay());
      assert.ok(await previewAlpha(136, 155) > 180, 'Redrawing the overlay should keep the active border');
      await send('touchCancel');
      assert.equal(await previewAlpha(136, 155), 0, 'Canceling should clear the active border');
      assert.deepEqual(await read(), []);
      await draw([148, 148], [148, 190]);
      assert.deepEqual(await read(), [['#ad241f', 4]]);
      assert.equal(await previewAlpha(136, 155), 0, 'The preview should clear once the area is selected');
      await draw([148, 170], [188, 232]);
      const brushPixels = await preview.evaluate(async () => {
        setEditorAnnotate(false);
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const template = document.createElement('template');
        template.innerHTML = nodes[0].bodyHtml;
        const ink = template.content.querySelector('svg.body-ink');
        ink.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const image = new Image();
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(ink.outerHTML);
        await image.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.canvas.width = 350;
        ctx.canvas.height = 295;
        ctx.drawImage(image, 0, 0);
        return [[115, 170], [148, 170], [188, 232], [130, 232]].map(([x, y]) => ctx.getImageData(x, y, 1, 1).data[3] > 0);
      });
      assert.deepEqual(brushPixels, [true, false, true, false]);
    } finally {
      await preview.close();
    }
  });

  test('stylus pressure changes pen and highlighter width and survives JMM export', async () => {
    const preview = await browser.newPage({ viewport: { width: 780, height: 750 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7767, titleHtml: 'Pressure test', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 290 }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
        MindMap.setWidth(12, 'pen');
        MindMap.setWidth(12, 'highlighter');
      });
      const overlay = await preview.locator('#inkOverlay').boundingBox();
      const input = await preview.context().newCDPSession(preview);
      const pen = (type, x, y, force) => input.send('Input.dispatchMouseEvent', { type, pointerType: 'pen',
        x: overlay.x + x, y: overlay.y + y, button: type === 'mouseMoved' ? 'none' : 'left',
        buttons: type === 'mouseReleased' ? 0 : 1, force });
      const draw = async y => {
        await pen('mousePressed', 35, y, 0.1);
        for (const [x, force] of [[65, 0.1], [90, 0.1], [145, 0.9], [174, 0.9], [205, 0.9]]) {
          await pen('mouseMoved', x, y, force);
        }
        await pen('mouseReleased', 205, y, 0);
      };
      await draw(80);
      await preview.locator('#tbHighlighter').click();
      await draw(130);
      await preview.locator('#tbPen').click();
      await preview.mouse.move(overlay.x + 35, overlay.y + 180);
      await preview.mouse.down();
      await preview.mouse.move(overlay.x + 205, overlay.y + 180, { steps: 5 });
      await preview.mouse.up();
      const live = await preview.evaluate(() => {
        const thickness = (ctx, y) => [65, 174].map(x => {
          const sample = ctx.getImageData(x, y - 15, 1, 30);
          return sample.data.filter((value, i) => i % 4 === 3 && value > 0).length;
        });
        return {
          pen: thickness(inkOverlay.penCtx, 80),
          highlighter: thickness(inkOverlay.hiCtx, 130),
          mouse: thickness(inkOverlay.penCtx, 180),
          pressures: inkOverlay.strokes.map(s => s.pressures?.map(value => Math.round(value * 10) / 10) || null)
        };
      });
      assert.ok(live.pen[0] > 0 && live.pen[1] > 2 * live.pen[0], JSON.stringify(live.pen));
      assert.ok(live.highlighter[0] > 0 && live.highlighter[1] > 2 * live.highlighter[0], JSON.stringify(live.highlighter));
      assert.ok(live.mouse[0] > 0);
      assert.equal(live.mouse[0], live.mouse[1]);
      assert.equal(live.pressures[2], null);
      for (const pressure of live.pressures.slice(0, 2)) {
        assert.equal(pressure[0], 0.1);
        assert.equal(pressure.at(-1), 0.9);
      }
      const saved = await preview.evaluate(async () => {
        setEditorAnnotate(false);
        MindMap.prepareNativeJmm();
        const archive = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(archive);
        MindMap.stageNativeJmm('Pressure test.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('JMM did not reopen');
        const markup = document.createElement('template');
        markup.innerHTML = nodes[0].bodyHtml;
        const svg = markup.content.querySelector('svg.body-ink');
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        const image = new Image();
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 350;
        canvas.height = 290;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const thickness = y => [65, 174].map(x => {
          const sample = ctx.getImageData(x, y - 15, 1, 30);
          return sample.data.filter((value, i) => i % 4 === 3 && value > 0).length;
        });
        return { pen: thickness(80), highlighter: thickness(130),
          pressures: loadInk(nodes[0], nodes[0].bodyHtml).map(s => s.pressures?.map(value => Math.round(value * 10) / 10) || null) };
      });
      assert.deepEqual(saved, { pen: live.pen, highlighter: live.highlighter, pressures: live.pressures });
    } finally {
      await preview.close();
    }
  });

  test('a stylus cancels palm ink and can write again while the palm stays down', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7766, titleHtml: 'Pen and palm', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 300 }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]); startCanvasAnnotation(nodes[0]);
      });
      const overlay = await preview.locator('#inkOverlay').boundingBox();
      const input = await preview.context().newCDPSession(preview);
      const touch = (type, x, y) => input.send('Input.dispatchTouchEvent', { type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: overlay.x + x, y: overlay.y + y, id: 1 }] });
      const pen = (type, x, y) => input.send('Input.dispatchMouseEvent', { type, pointerType: 'pen',
        x: overlay.x + x, y: overlay.y + y, button: type === 'mouseMoved' ? 'none' : 'left',
        buttons: type === 'mouseReleased' ? 0 : 1, force: type === 'mouseReleased' ? 0 : 0.6 });
      const read = () => preview.evaluate(() => inkOverlay.strokes.map(stroke => stroke.pts.map(point => point.map(Math.round))));

      await touch('touchStart', 55, 180);
      await touch('touchMove', 74, 189);
      await preview.waitForFunction(() => inkOverlay.strokes[0]?.pts.length > 1);
      await pen('mousePressed', 140, 75);
      await pen('mouseMoved', 192, 89);
      await pen('mouseReleased', 192, 89);
      assert.deepEqual(await read(), [[[140, 75], [192, 89]]]);
      await touch('touchMove', 95, 202);
      await pen('mousePressed', 140, 112);
      await pen('mouseMoved', 185, 126);
      await pen('mouseReleased', 185, 126);
      const written = [[[140, 75], [192, 89]], [[140, 112], [185, 126]]];
      assert.deepEqual(await read(), written);
      await touch('touchEnd');
      await touch('touchStart', 70, 222);
      await touch('touchMove', 111, 234);
      await touch('touchEnd');
      assert.deepEqual(await read(), [...written, [[70, 222], [111, 234]]]);
    } finally {
      await preview.close();
    }
  });

  test('a left-side body resizes from its bottom-left corner and keeps its right edge', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Left resize grip', nodes: [
          { id: 4137, titleHtml: 'Root', x: 500, y: 250 },
          { id: 4138, parentId: 4137, side: 'left', titleHtml: 'Left note', x: 250, y: 250,
            bodyHtml: '<p>Left body</p>', rolledUp: false, bodyW: 210, bodyH: 120 },
          { id: 4139, parentId: 4137, side: 'right', titleHtml: 'Right note', x: 700, y: 250,
            bodyHtml: '<p>Right body</p>', rolledUp: false, bodyW: 210, bodyH: 120 }
        ] });
        select(nodes[2], { part: 'body' });
        panToNodeInstant(nodes[1]);
      });
      const rightBody = preview.locator('.node').filter({ hasText: 'Right note' }).locator(':scope > .body.open');
      const rightGrip = rightBody.locator(':scope > .resize');
      const [right, rightHandle] = await Promise.all([rightBody.boundingBox(), rightGrip.boundingBox()]);
      assert.ok(Math.abs(rightHandle.x + rightHandle.width - right.x - right.width) <= 3);
      await preview.evaluate(() => select(nodes[1], { part: 'body' }));
      await rightGrip.waitFor({ state: 'hidden' });
      const leftBody = preview.locator('.node.selected > .body.open');
      const grip = leftBody.locator(':scope > .resize');
      const [body, handle] = await Promise.all([
        leftBody.boundingBox(), grip.boundingBox()
      ]);
      assert.ok(Math.abs(handle.x - body.x) <= 3, 'The left resize grip should sit at the left edge');
      assert.ok(Math.abs(handle.y + handle.height - body.y - body.height) <= 3, 'The resize grip should sit at the bottom edge');

      const geometry = () => preview.evaluate(() => {
        const note = nodes.find(n => n.id === 4138);
        return [note.x + note.bodyW, note.bodyW, note.bodyH];
      });
      const [rightEdge, width, height] = await geometry();
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x - 55, y + 25, { steps: 5 });
      await preview.mouse.up();
      assert.deepEqual(await geometry(), [rightEdge, width + 55, height + 25]);

      const resized = await grip.boundingBox();
      await preview.mouse.move(resized.x + resized.width / 2, resized.y + resized.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(resized.x + resized.width / 2 + 200, resized.y + resized.height / 2, { steps: 5 });
      await preview.mouse.up();
      assert.deepEqual(await geometry(), [rightEdge, 100, height + 25]);

      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await geometry(), [rightEdge, 100, height + 25]);
    } finally {
      await preview.close();
    }
  });

  test('resizing a rolled pill preserves its own width separately from the note body', async () => {
    const preview = await browser.newPage({ viewport: { width: 960, height: 700 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Pill width', nodes: [
        { id: 4143, titleHtml: 'Root', x: 680, y: 420 },
        { id: 4144, parentId: 4143, side: 'left', titleHtml: 'Left note', x: 420, y: 420,
          bodyHtml: '<p>Note body</p>', bodyW: 210, bodyH: 132 }
      ] }));
      const selectNote = () => preview.evaluate(() => {
        const note = nodes[1];
        select(note);
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: note.x + 60, centerY: note.y + 60 });
      });
      const grip = preview.getByRole('button', { name: 'Resize pill width' });
      const rollup = preview.locator('.node.selected > .titlebar > .rollup');
      const read = () => preview.evaluate(() => {
        const node = nodes[1];
        return { width: node.el.offsetWidth, right: node.x + node.el.offsetWidth,
          pill: node.pillW ?? null, body: node.bodyW, height: node.bodyH };
      });
      const waitWidth = width => preview.waitForFunction(expected => nodes[1].el.offsetWidth === expected, width);

      assert.equal(await grip.isVisible(), false);
      await selectNote();
      const initial = await read();
      const box = await grip.boundingBox();
      const noteBox = await preview.locator('.node.selected').boundingBox();
      assert.equal(box.x, noteBox.x);
      const touch = await preview.context().newCDPSession(preview);
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x - (320 - initial.width), y: point.y + 18 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await waitWidth(320);
      assert.deepEqual(await read(), { ...initial, width: 320, pill: 320 });

      await rollup.tap();
      await preview.locator('.node.selected > .body.open').waitFor();
      assert.equal(await grip.isVisible(), false);
      assert.equal((await read()).width, 320);
      await rollup.tap();
      await grip.waitFor();
      const saved = await preview.evaluate(() => MindMap.prepareJmmSave().content);
      assert.equal(Object.hasOwn(JSON.parse(saved).nodes[1], 'pillW'), false);
      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(data => loadJsonData(JSON.parse(data)), saved);
      await selectNote();
      assert.deepEqual(await read(), { ...initial, width: 320, pill: 320 });

      await grip.press('Home');
      await waitWidth(initial.width);
      assert.deepEqual(await read(), initial);
      await rollup.tap();
      await waitWidth(210);
      await rollup.tap();
      await grip.waitFor();
      await waitWidth(initial.width);
      assert.equal((await read()).pill, null);
    } finally {
      await preview.close();
    }
  });

  test('resizing a note at the bottom keeps panning while the handle stays in view', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 750, height: 470 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Resize at edge', nodes: [
          { id: 4140, titleHtml: 'Root', x: 300, y: 200 },
          { id: 4141, parentId: 4140, titleHtml: 'Resize note', x: 680, y: 690, bodyHtml: '<p>Resizable</p>',
            rolledUp: false, bodyW: 220, bodyH: 140 }
        ] });
        const note = nodes[1];
        select(note, { part: 'body' });
        panToNodeInstant(note);
        const rect = note.el.querySelector('.resize').getBoundingClientRect();
        const bottom = canvas.getBoundingClientRect().top + canvas.clientHeight;
        canvas.scrollTop -= bottom - rect.bottom - 42;
      });
      const handle = mapPage.locator('.node.selected .resize');
      const box = await handle.boundingBox();
      const before = await mapPage.evaluate(() => [canvas.scrollTop, selected.bodyH]);
      const x = box.x + 12;
      await mapPage.mouse.move(x, box.y + 12);
      await mapPage.mouse.down();
      await mapPage.mouse.move(x, 467, { steps: 4 });
      await mapPage.waitForFunction(top => canvas.scrollTop > top + 45, before[0], { timeout: 5000 });
      await mapPage.mouse.up();
      const after = await mapPage.evaluate(() => [canvas.scrollTop, selected.bodyH]);
      assert.ok(after[0] > before[0] + 45 && after[1] > before[1] + 65);
      const resized = await handle.boundingBox();
      assert.ok(resized.y >= 40 && resized.y + resized.height <= 472);
    } finally {
      await mapPage.close();
    }
  });

  test('resize handles stay clear and respond to touch while annotating', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 700 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const touch = await preview.context().newCDPSession(preview);
      const grip = preview.locator('.node.selected > .body > .resize');
      const hitTarget = (x, y) => preview.evaluate(({ x, y }) => {
        const hit = document.elementFromPoint(x, y);
        return hit?.id || hit?.className;
      }, { x, y });
      const draw = async () => {
        const box = await preview.locator('#inkOverlay').boundingBox();
        await preview.mouse.move(box.x + 25, box.y + 35);
        await preview.mouse.down();
        await preview.mouse.move(box.x + 85, box.y + 48, { steps: 5 });
        await preview.mouse.up();
      };
      const state = () => preview.evaluate(() => ({
        width: selected.bodyW, height: selected.bodyH,
        annotationActive: editorAnnotating && editingNode === selected,
        strokes: inkOverlay.strokes.map(stroke => stroke.pts)
      }));
      for (const bodyType of ['canvas', 'richtext']) {
        await preview.evaluate(bodyType => {
          loadJsonData({ schemaVersion: 2, name: 'Resize ink', nodes: [
            { id: 4142, titleHtml: 'Root' },
            { id: 4143, parentId: 4142, titleHtml: 'Drawing', bodyType,
              bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 280, bodyH: 155 }
          ] });
          const note = nodes[1];
          select(note);
          panToNodeInstant(note);
          if (bodyType === 'canvas') startCanvasAnnotation(note);
          else {
            openTiptapEditor(note, 'body');
            setEditorAnnotate(true);
          }
        }, bodyType);
        await draw();
        const before = await state();
        const box = await grip.boundingBox();
        const start = { x: box.x + 9, y: box.y + 9 };
        assert.equal(await hitTarget(start.x, start.y), 'resize', bodyType);
        assert.equal(await hitTarget(box.x - 5, start.y), 'inkOverlay', bodyType);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        for (const step of [1, 2, 3]) {
          await touch.send('Input.dispatchTouchEvent', {
            type: 'touchMove', touchPoints: [{ x: start.x + step * 15, y: start.y + step * 12 }]
          });
        }
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await preview.waitForFunction(width => !resizing && selected.bodyW > width + 10, before.width);
        const after = await state();
        assert.ok(after.height > before.height + 10, bodyType);
        assert.equal(after.annotationActive, true, bodyType);
        assert.deepEqual(after.strokes, before.strokes, bodyType);
        const resized = await grip.boundingBox();
        assert.equal(await hitTarget(resized.x + 9, resized.y + 9), 'resize', bodyType);
        await draw();
        assert.equal((await state()).strokes.length, before.strokes.length + 1, bodyType);
      }
    } finally {
      await preview.close();
    }
  });

  test('ink clips inside board frames and rounded title frames', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 650 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Ink frame', nodes: [
          { id: 4145, titleHtml: 'Board', type: 'board', side: 'left', boardW: 285, boardH: 195,
            cloud: { board: true, fill: '#ffffff', border: '#215bcf' } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        drawClouds();
        MindMap.setMode('annotate');
        MindMap.setTool('pen');
        MindMap.setColor('#ff0000');
        MindMap.setWidth(18);
      });
      const outline = preview.locator('#clouds > path');
      const frame = await outline.boundingBox();
      const x = frame.x + 75, y = frame.y;
      await preview.mouse.move(x, y + 30);
      await preview.mouse.down();
      await preview.mouse.move(x, y - 10, { steps: 8 });
      await preview.mouse.up();
      const stroke = preview.locator('#annLayer g[clip-path] > polyline');
      assert.equal(await stroke.count(), 1);
      const clip = preview.locator('#clip-4145 rect');
      assert.equal(await clip.getAttribute('rx'), '4');
      assert.equal(await clip.getAttribute('width'), '281');
      const frameY = await outline.evaluate(path => {
        const box = path.getBBox();
        return new DOMPoint(box.x, box.y).matrixTransform(path.getScreenCTM()).y;
      });
      const screenshot = await preview.screenshot();
      const colors = await preview.evaluate(async ({ bytes, x, y }) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)], { type: 'image/png' }));
        const sample = document.createElement('canvas');
        sample.width = bitmap.width;
        sample.height = bitmap.height;
        const ctx = sample.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        return [0, 8].map(dy => [...ctx.getImageData(Math.round(x), Math.round(y + dy), 1, 1).data]);
      }, { bytes: [...screenshot], x, y: frameY });
      assert.ok(colors[0][2] > colors[0][0], `Frame pixel ${colors[0]}`);
      assert.ok(colors[1][0] > 230 && colors[1][1] < 30, `Ink pixel ${colors[1]}`);
      await preview.evaluate(() => MindMap.setTool('highlighter'));
      await preview.mouse.move(x + 30, y + 30);
      await preview.mouse.down();
      await preview.mouse.move(x + 80, y + 30, { steps: 8 });
      await preview.mouse.up();
      assert.equal(await stroke.count(), 2);
      const highlightOpacity = () => stroke.nth(1).evaluate(el => getComputedStyle(el).fillOpacity);
      assert.equal(await highlightOpacity(), '0.2');
      assert.equal(await stroke.nth(1).getAttribute('fill'), '#fdd835');
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await stroke.count(), 2);
      assert.equal(await highlightOpacity(), '0.2');
      assert.equal(await clip.getAttribute('width'), '281');

      await preview.evaluate(() => {
        MindMap.setMode('select');
        loadJsonData({ schemaVersion: 2, name: 'Title ink', nodes: [{ id: 4146, titleHtml: 'Rounded title' }] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'title');
        setEditorAnnotate(true);
      });
      assert.deepEqual(await preview.locator('.node.selected > .titlebar').evaluate(title => {
        const { left, top, width, height } = title.getBoundingClientRect();
        return [[left + .5, top + height / 2], [left + 2.5, top + 2.5], [left + width / 2, top + height / 2]]
          .map(([x, y]) => document.elementFromPoint(x, y)?.id === 'inkOverlay');
      }), [false, false, true]);
    } finally {
      await preview.close();
    }
  });

  test('resizing a nested note pans its Canvas or scrolls its containing note', async () => {
    const preview = await browser.newPage({ viewport: { width: 740, height: 620 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const touch = await preview.context().newCDPSession(preview);
      for (const [bodyType, fullScreen] of [['canvas', false], ['canvas', true], ['richtext', false]]) {
        await preview.evaluate(type => {
          loadJsonData({ schemaVersion: 2, name: 'Resize nested', nodes: [
            { id: 4147, titleHtml: 'Owner', bodyType: type, bodyHtml: '<p>Owner text</p>', rolledUp: false, bodyW: 320, bodyH: 245 },
            { id: 4148, parentId: 4147, inBody: true, isNestedMapRoot: true, titleHtml: 'Child', x: 100, y: 62,
              bodyW: 155, bodyH: 108, rolledUp: false }
          ] });
          select(nodes[1], { part: 'body' });
          panToNodeInstant(nodes[0]);
        }, bodyType);
        if (fullScreen) {
          await preview.evaluate(() => select(nodes[0]));
          await preview.locator('#tbMax').tap();
          await preview.locator('#maxOverlay.open').waitFor();
          await preview.evaluate(() => select(nodes[1], { part: 'body' }));
        }
        const scroll = () => preview.evaluate(() => {
          const owner = nodes[0];
          const host = owner.el.querySelector(':scope > .body > .body-content');
          return {
            outer: [canvas.scrollLeft, canvas.scrollTop],
            inner: owner.bodyType === 'canvas' ? [-(owner.innerPanX || 0), -(owner.innerPanY || 0)] : [host.scrollLeft, host.scrollTop],
            child: [nodes[1].x, nodes[1].y, nodes[1].bodyW, nodes[1].bodyH]
          };
        });
        const before = await scroll();
        const viewport = await preview.locator('.node:has(> .body > .body-canvas) > .body > .body-content').boundingBox();
        const handle = preview.locator('.node.selected > .body > .resize');
        const grip = await handle.boundingBox();
        const x = viewport.x + viewport.width - 4, y = viewport.y + viewport.height - 4;
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: grip.x + 9, y: grip.y + 9 }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
        await preview.waitForFunction(() => {
          const owner = nodes[0];
          const host = owner.el.querySelector(':scope > .body > .body-content');
          return owner.bodyType === 'canvas' ? owner.innerPanX < -7 && owner.innerPanY < -7 : host.scrollLeft > 7 && host.scrollTop > 7;
        });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const after = await scroll();
        assert.deepEqual(after.outer, before.outer, bodyType);
        assert.deepEqual(after.child.slice(0, 2), before.child.slice(0, 2), bodyType);
        assert.ok(after.child[2] > before.child[2] && after.child[3] > before.child[3], bodyType);
        assert.ok(after.inner.every(value => value > 7), bodyType);
        const resized = await handle.boundingBox();
        assert.ok(resized.x + 9 <= viewport.x + viewport.width && resized.y + 9 <= viewport.y + viewport.height, bodyType);
      }
    } finally {
      await preview.close();
    }
  });

  test('checked left siblings align as their pill widths grow', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 880, height: 640 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Left siblings', nodes: [
          { id: 4130, titleHtml: 'Root' },
          { id: 4131, parentId: 4130, side: 'left', titleHtml: 'Initial task', checkEnabled: true }
        ] });
        select(nodes[1]);
        addSiblingOfType('normal');
      });
      await mapPage.waitForFunction(() => selected && !selected._justSelected);
      await mapPage.locator('.node.selected .dots').click();
      await mapPage.locator('#menu').getByRole('button', { name: 'Node properties' }).click();
      const properties = mapPage.getByRole('dialog', { name: 'Node properties' });
      await properties.getByRole('tab', { name: 'Tasks' }).click();
      await properties.getByRole('checkbox', { name: 'Enable checkbox' }).check();
      await properties.getByRole('button', { name: 'Apply', exact: true }).click();
      await mapPage.waitForFunction(() => {
        const { el } = selected;
        return el.offsetWidth === parseInt(el.style.width) && !el.getAnimations().some(a => a.playState === 'running');
      });
      const edges = await mapPage.evaluate(() => nodes[0].children.map(n => n.el.getBoundingClientRect().right));
      assert.ok(Math.abs(edges[0] - edges[1]) < 1, `Different right edges: ${edges.join(', ')}`);
    } finally {
      await mapPage.close();
    }
  });

  test('a wrapped left pill fits its title and shrinks when its checkbox is removed', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Wrapped left task', nodes: [
          { id: 8515, titleHtml: 'Root' },
          { id: 8516, parentId: 8515, side: 'left', titleHtml: 'Task', checkEnabled: true },
          { id: 8517, parentId: 8515, side: 'left', titleHtml: 'Sibling' }
        ] });
        layoutHierarchical(nodes[0]);
        select(nodes[1]);
        panToNodeInstant(nodes[1]);
      });
      const dimensions = () => preview.evaluate(() => {
        const [, task, sibling] = nodes;
        const title = task.el.querySelector('.title');
        const range = document.createRange();
        range.selectNodeContents(title.querySelector('p') || title);
        const lines = [...range.getClientRects()].map(rect => Math.round(rect.width * 64) / 64);
        return {
          width: task.el.offsetWidth, height: task.el.offsetHeight, lines,
          spareWidth: title.offsetWidth - Math.max(...lines),
          rightOffset: task.x + task.el.offsetWidth - (sibling.x + sibling.el.offsetWidth),
          checkbox: task.el.querySelector('.chk').offsetWidth > 0
        };
      });
      const title = preview.locator('.node.selected .title');
      const initial = await dimensions();
      await title.dblclick();
      await title.locator('.ProseMirror').press('Control+a');
      await preview.keyboard.insertText('Tile causes word wrapping');
      const draft = await dimensions();
      await preview.getByRole('button', { name: 'Done', exact: true }).tap();
      const wrapped = await dimensions();
      assert.equal(await title.textContent(), 'Tile causes word wrapping');
      assert.equal(wrapped.lines.length, 2);
      assert.ok(wrapped.height > initial.height);
      assert.ok(wrapped.width < draft.width && wrapped.spareWidth <= 1, JSON.stringify(wrapped));
      assert.equal(wrapped.rightOffset, 0);
      assert.equal(wrapped.checkbox, true);

      await preview.evaluate(() => showNodeSettings(selected));
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      await properties.getByRole('tab', { name: 'Tasks' }).tap();
      await properties.getByRole('checkbox', { name: 'Enable checkbox' }).uncheck();
      await properties.getByRole('button', { name: 'Apply', exact: true }).tap();
      const unchecked = await dimensions();
      assert.equal(unchecked.checkbox, false);
      assert.ok(unchecked.width < wrapped.width);
      assert.deepEqual(unchecked.lines, wrapped.lines);
      assert.equal(unchecked.rightOffset, 0);
    } finally {
      await preview.close();
    }
  });

  test('adding a checkbox reflows the branch at the final pill size', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8511, titleHtml: 'Root' },
          { id: 8512, parentId: 8511, titleHtml: 'Set up the project' },
          { id: 8513, parentId: 8511, titleHtml: 'Second task' },
          { id: 8514, parentId: 8512, titleHtml: 'Child task' }
        ] });
        select(nodes[1]);
        panToNodeInstant(nodes[1]);
      });
      const geometry = () => preview.evaluate(() => {
        const [task, sibling, child] = [8512, 8513, 8514].map(id => nodes.find(node => node.id === id));
        const titlebar = task.el.querySelector(':scope > .titlebar');
        return {
          width: task.el.offsetWidth,
          siblingGap: sibling.y - task.y - task.el.offsetHeight,
          childOffset: child.y + child.el.offsetHeight / 2 - task.y - task.el.offsetHeight / 2,
          foldOffset: task.el.querySelector(':scope > .fold').offsetTop,
          titleHeight: titlebar.offsetHeight
        };
      });
      const apply = async (enabled, progress) => {
        await preview.evaluate(() => showNodeSettings(nodes.find(node => node.id === 8512)));
        const properties = preview.getByRole('dialog', { name: 'Node properties' });
        await properties.getByRole('tab', { name: 'Tasks' }).click();
        const checkbox = properties.getByRole('checkbox', { name: 'Enable checkbox' });
        const progressBar = properties.getByRole('checkbox', { name: 'Show as progress bar' });
        if (enabled) {
          await checkbox.check();
          await progressBar.setChecked(progress);
          await properties.getByRole('checkbox', { name: 'Summarize children' }).setChecked(progress);
        } else await checkbox.uncheck();
        await properties.getByRole('button', { name: 'Apply', exact: true }).click();
        const layout = await geometry();
        assert.equal(layout.siblingGap, 24);
        assert.equal(layout.childOffset, 0);
        assert.ok(Math.abs(layout.foldOffset - (layout.titleHeight - 18) / 2) < 1);
        return layout.width;
      };
      const initialWidth = (await geometry()).width;
      const checkboxWidth = await apply(true, false);
      assert.ok(checkboxWidth > initialWidth);
      assert.ok(await apply(true, true) > checkboxWidth);
      assert.equal(await apply(false, false), initialWidth);
      const restoredSettings = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const task = nodes.find(node => node.id === 8512);
        return [task.checkEnabled, task.checkProgress, task.checkSummary];
      });
      assert.deepEqual(restoredSettings, [false, false, false]);
      assert.equal(await apply(true, false), checkboxWidth);
    } finally {
      await preview.close();
    }
  });

  test('dragging empty canvas pans with mouse and touch', async () => {
    for (const touch of [false, true]) {
      const mapPage = await browser.newPage({ viewport: { width: 720, height: 520 }, isMobile: touch, hasTouch: touch });
      try {
        await mapPage.goto(MAP_URL);
        await mapPage.waitForFunction(() => initComplete);
        await mapPage.evaluate(() => {
          loadJsonData({
            schemaVersion: 2,
            name: 'Canvas drag',
            nodes: [
              { id: 4160, titleHtml: 'Root', x: 400, y: 400 },
              { id: 4161, titleHtml: 'Floating note', x: 850, y: 780, isFloatingRoot: true },
              { id: 4162, titleHtml: 'Distant note', x: 1700, y: 1300, isFloatingRoot: true }
            ]
          });
          restoreJmmViewport({ zoom: 1.4, originX: 400, originY: 400, centerX: 850, centerY: 650 });
          select(nodes[0]);
        });
        const read = () => mapPage.evaluate(() => ({
          left: canvas.scrollLeft, top: canvas.scrollTop, zoom: pinchScale, selection: selected?.id ?? null,
          positions: nodes.map(n => [n.x, n.y])
        }));
        const point = { x: 210, y: 320 };
        const isBlank = () => mapPage.evaluate(({ x, y }) => [canvas, content].includes(document.elementFromPoint(x, y)), point);
        assert.ok(await isBlank());
        const before = await read();
        const end = { x: point.x - 80, y: point.y - 60 };
        if (touch) {
          const session = await mapPage.context().newCDPSession(mapPage);
          await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
          await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          await mapPage.mouse.move(point.x, point.y);
          await mapPage.mouse.down();
          await mapPage.mouse.move(end.x, end.y, { steps: 4 });
          await mapPage.mouse.up();
        }
        assert.deepEqual(await read(), { ...before, left: before.left + 80, top: before.top + 60 });
        assert.ok(await isBlank());
        if (touch) await mapPage.touchscreen.tap(point.x, point.y);
        else await mapPage.mouse.click(point.x, point.y);
        assert.equal((await read()).selection, null);

        if (!touch) {
          await mapPage.evaluate(() => panToNodeInstant(nodes.find(n => n.id === 4161)));
          const title = mapPage.locator('.title').filter({ hasText: 'Floating note' });
          const box = await title.boundingBox();
          const beforeNodeDrag = await read();
          await mapPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await mapPage.mouse.down();
          await mapPage.mouse.move(box.x + box.width / 2 + 42, box.y + box.height / 2 + 28, { steps: 4 });
          await mapPage.mouse.up();
          const afterNodeDrag = await read();
          assert.equal(afterNodeDrag.left, beforeNodeDrag.left);
          assert.equal(afterNodeDrag.top, beforeNodeDrag.top);
          assert.deepEqual(afterNodeDrag.positions[1], [beforeNodeDrag.positions[1][0] + 30, beforeNodeDrag.positions[1][1] + 20]);
        }
      } finally {
        await mapPage.close();
      }
    }
  });

  test('panning reaches a floating branch moved left of the root', async () => {
    for (const touch of [false, true]) {
      const mapPage = await browser.newPage({ viewport: { width: 820, height: 620 }, isMobile: touch, hasTouch: touch });
      try {
        await mapPage.goto(MAP_URL);
        await mapPage.waitForFunction(() => initComplete);
        await mapPage.evaluate(zoom => {
          loadJsonData({ schemaVersion: 2, name: 'Left branch', nodes: [
            { id: 4180, titleHtml: 'Root', x: 240, y: 350 },
            { id: 4181, titleHtml: 'Floating branch', x: 590, y: 400 },
            { id: 4182, parentId: 4181, titleHtml: 'Child', x: 455, y: 400, side: 'left' },
            { id: 4183, parentId: 4182, titleHtml: 'Far descendant', x: 320, y: 400, side: 'left' }
          ] });
          restoreJmmViewport({ zoom, originX: 240, originY: 350, centerX: 500, centerY: 450 });
        }, touch ? 1.4 : 1);
        const session = touch && await mapPage.context().newCDPSession(mapPage);
        const drag = async (start, end) => {
          if (touch) {
            await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
            await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
            await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else {
            await mapPage.mouse.move(start.x, start.y);
            await mapPage.mouse.down();
            await mapPage.mouse.move(end.x, end.y, { steps: 4 });
            await mapPage.mouse.up();
          }
        };
        const read = () => mapPage.evaluate(() => {
          const root = nodes[0].el.getBoundingClientRect();
          const far = nodes[3].el.getBoundingClientRect();
          return { root: [root.left, root.top], far: [far.left, far.right], width: canvas.clientWidth,
            positions: nodes.map(n => [n.x, n.y]) };
        });
        const box = await mapPage.locator('.title').getByText('Floating branch', { exact: true }).boundingBox();
        const start = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
        const before = await read();
        await drag(start, { x: 65, y: start.y });
        const dropped = await read();
        assert.ok(dropped.positions[1][0] < dropped.positions[0][0]);
        assert.ok(dropped.far[0] < 0);
        assert.ok(dropped.root.every((coordinate, axis) => Math.abs(coordinate - before.root[axis]) <= 1));

        const blank = { x: 100, y: 480 };
        assert.ok(await mapPage.evaluate(({ x, y }) =>
          [canvas, content, edgesSvg].includes(document.elementFromPoint(x, y)), blank));
        await drag(blank, { x: 620, y: blank.y });
        const panned = await read();
        assert.ok(panned.far[0] >= 0 && panned.far[1] <= panned.width,
          `The leftmost descendant should be visible after panning, got ${panned.far}`);
        assert.deepEqual(panned.positions, dropped.positions);
      } finally {
        await mapPage.close();
      }
    }
  });

  test('dragging the main root moves its branch with mouse and touch while the canvas stays put', async () => {
    for (const touch of [false, true]) {
      const mapPage = await browser.newPage({ viewport: { width: 820, height: 620 }, isMobile: touch, hasTouch: touch });
      try {
        await mapPage.goto(MAP_URL);
        await mapPage.waitForFunction(() => initComplete);
        await mapPage.evaluate(() => {
          loadJsonData({ schemaVersion: 2, name: 'Drag main branch', nodes: [
            { id: 4190, titleHtml: 'Main root', x: 400, y: 400, rolledUp: false, bodyW: 240, bodyH: 145, bodyHtml: '<p>Root note</p>' },
            { id: 4191, parentId: 4190, titleHtml: 'Branch child', x: 680, y: 425 },
            { id: 4192, parentId: 4190, titleHtml: 'Nested box', x: 20, y: 60, inBody: true, isNestedMapRoot: true },
            { id: 4193, titleHtml: 'Independent root', x: 1200, y: 950 }
          ] });
          restoreJmmViewport({ zoom: 1.4, originX: 400, originY: 400, centerX: 580, centerY: 480 });
          select(nodes[0]);
        });
        const read = () => mapPage.evaluate(() => ({
          scroll: [canvas.scrollLeft, canvas.scrollTop], zoom: pinchScale, positions: nodes.map(n => [n.x, n.y])
        }));
        const title = mapPage.locator('.title').getByText('Main root', { exact: true });
        const box = await title.boundingBox();
        const start = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
        const end = { x: start.x - 56, y: start.y - 42 };
        const before = await read();
        if (touch) {
          const session = await mapPage.context().newCDPSession(mapPage);
          await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
          await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
          await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          await mapPage.mouse.move(start.x, start.y);
          await mapPage.mouse.down();
          await mapPage.mouse.move(end.x, end.y, { steps: 4 });
          await mapPage.mouse.up();
        }
        const after = await read();
        assert.deepEqual(after.scroll, before.scroll);
        assert.equal(after.zoom, before.zoom);
        assert.deepEqual(after.positions, before.positions.map(([x, y], i) => i < 2 ? [x - 40, y - 30] : [x, y]));

        await mapPage.evaluate(() => layoutHierarchical(nodes[0]));
        const reflowed = await read();
        assert.deepEqual(reflowed.positions[0], after.positions[0]);
        assert.deepEqual(reflowed.positions.slice(2), after.positions.slice(2));
      } finally {
        await mapPage.close();
      }
    }
  });

  test('scroll wheel zooms at the pointer and scrollable notes still scroll', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 720, height: 520 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Wheel zoom',
          nodes: [
            { id: 4170, titleHtml: 'Root', x: 400, y: 400 },
            { id: 4171, parentId: 4170, titleHtml: 'Scroll note', x: 600, y: 400, rolledUp: false,
              bodyW: 220, bodyH: 110, bodyHtml: '<p>Scrollable note content</p>'.repeat(25) },
            { id: 4172, parentId: 4170, titleHtml: 'Distant note', x: 1500, y: 1200 }
          ]
        });
        select(nodes[0]);
      });
      const pointer = { x: 245, y: 270 };
      const read = () => mapPage.evaluate(({ x, y }) => {
        const rect = content.getBoundingClientRect();
        return { zoom: pinchScale, selection: selected?.id, x: (x - rect.left) / pinchScale,
          y: (y - rect.top) / pinchScale };
      }, pointer);
      const before = await read();
      await mapPage.mouse.move(pointer.x, pointer.y);
      await mapPage.mouse.wheel(0, -100);
      await mapPage.waitForFunction(zoom => pinchScale > zoom, before.zoom);
      const zoomedIn = await read();
      assert.equal(zoomedIn.selection, before.selection);
      assert.ok(Math.abs(zoomedIn.x - before.x) < 1 && Math.abs(zoomedIn.y - before.y) < 1);
      await mapPage.mouse.wheel(0, 200);
      await mapPage.waitForFunction(zoom => pinchScale < zoom, before.zoom);
      const zoomedOut = await read();
      assert.ok(Math.abs(zoomedOut.x - before.x) < 2 && Math.abs(zoomedOut.y - before.y) < 2);

      const savedView = await mapPage.evaluate(() => readJmmViewport());
      await mapPage.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal((await read()).zoom, savedView.zoom);

      await mapPage.evaluate(() => {
        const note = nodes.find(n => n.id === 4171);
        select(note);
        panToNodeInstant(note);
      });
      const preview = mapPage.locator('.node').filter({ hasText: 'Scroll note' }).locator('.live-preview');
      const box = await preview.boundingBox();
      await mapPage.mouse.move(box.x + 20, box.y + 20);
      await mapPage.mouse.wheel(0, 60);
      await mapPage.waitForFunction(() => nodes.find(n => n.id === 4171).el.querySelector('.live-preview').scrollTop > 0, null, { timeout: 5000 });
      assert.equal((await read()).zoom, savedView.zoom);
    } finally {
      await mapPage.close();
    }
  });

  test('successive map pinches keep the map point under the two fingers', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Pinch test', nodes: [
          { id: 4290, titleHtml: 'Root', x: 250, y: 250 },
          { id: 4291, parentId: 4290, titleHtml: 'Far branch', x: 1300, y: 1300 }
        ] });
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: 625, centerY: 570 });
      });
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      const fingers = ([x, y], gap) => [{ x: x - gap, y, id: 0 }, { x: x + gap, y, id: 1 }];
      const read = ([x, y]) => preview.evaluate(([x, y]) => {
        const rect = content.getBoundingClientRect();
        return { zoom: pinchScale, x: (x - rect.left) / pinchScale, y: (y - rect.top) / pinchScale };
      }, [x, y]);
      const gestures = [
        { from: [205, 320], to: [205, 320], initialGap: 50, finalGap: 75, zoom: 1.5 },
        { from: [142, 486], to: [142, 486], initialGap: 60, finalGap: 90, zoom: 2.25 },
        { from: [239, 230], to: [203, 195], initialGap: 76, finalGap: 38, zoom: 1.125 }
      ];
      for (const { from, to, initialGap, finalGap, zoom } of gestures) {
        const before = await read(from);
        const start = fingers(from, initialGap);
        await send('touchStart', [start[0]]);
        await send('touchStart', start);
        assert.deepEqual(await read(from), before);
        await send('touchMove', fingers(to, finalGap));
        await send('touchEnd', []);
        const after = await read(to);
        assert.equal(after.zoom, zoom);
        assert.ok(Math.abs(after.x - before.x) * zoom <= 1 && Math.abs(after.y - before.y) * zoom <= 1,
          `Pinching moved the map point from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
      }
    } finally {
      await preview.close();
    }
  });

  test('Center map in the global popup centers the root at 100% zoom', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Center map test', nodes: [
          { id: 4292, titleHtml: 'Root', x: 200, y: 220 },
          { id: 4293, parentId: 4292, titleHtml: 'Folded branch', x: 400, y: 430, folded: true },
          { id: 4294, parentId: 4293, titleHtml: 'Hidden node', x: 2000, y: 1800 }
        ] });
      });
      const touch = await preview.context().newCDPSession(preview);
      const command = preview.getByRole('button', { name: 'Center map', exact: true });
      const more = preview.locator('.type-menu').getByRole('button', { name: 'More', exact: true });
      const point = { x: 75, y: 120 };
      for (const useTouch of [false, true]) {
        const before = await preview.evaluate(zoom => {
          restoreJmmViewport({ zoom, originX: 400, originY: 350, centerX: 850, centerY: 800 });
          return nodes.map(({ id, x, y, folded }) => ({ id, x, y, folded }));
        }, useTouch ? 0.6 : 1.4);
        if (useTouch) {
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await more.waitFor();
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await more.tap();
          await command.tap();
        } else {
          await preview.mouse.click(point.x, point.y, { button: 'right' });
          await more.click();
          await command.click();
        }
        const { zoom, deltaX, deltaY, positions } = await preview.evaluate(() => {
          const root = nodes[0].el.getBoundingClientRect();
          const viewport = canvas.getBoundingClientRect();
          return {
            zoom: pinchScale,
            deltaX: root.left + root.width / 2 - viewport.left - canvas.clientWidth / 2,
            deltaY: root.top + root.height / 2 - viewport.top - canvas.clientHeight / 2,
            positions: nodes.map(({ id, x, y, folded }) => ({ id, x, y, folded }))
          };
        });
        assert.equal(zoom, 1);
        assert.ok(Math.abs(deltaX) <= 1 && Math.abs(deltaY) <= 1, JSON.stringify({ deltaX, deltaY }));
        assert.deepEqual(positions, before);
        assert.equal(await command.count(), 0);
      }
    } finally {
      await preview.close();
    }
  });

  test('the minimap viewport follows wheel zoom, touch pinch and minimap drag', async () => {
    const preview = await browser.newPage({ viewport: { width: 720, height: 560 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Minimap zoom', nodes: [
          { id: 4280, titleHtml: 'Root', x: 200, y: 200 },
          { id: 4281, parentId: 4280, titleHtml: 'Distant note', x: 1900, y: 1450 }
        ] });
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: 1000, centerY: 800 });
        const ctx = document.getElementById('minimapCanvas').getContext('2d');
        const strokeRect = ctx.strokeRect.bind(ctx);
        ctx.strokeRect = (...rect) => {
          ctx.viewportRect = rect;
          strokeRect(...rect);
        };
      });
      await preview.getByRole('button', { name: 'Minimap', exact: true }).tap();
      const read = () => preview.evaluate(() => {
        const minimap = document.getElementById('minimapCanvas');
        const map = content.getBoundingClientRect();
        const bounds = nodeMapBounds();
        const view = canvas.getBoundingClientRect();
        const mapWidth = (bounds.maxX - bounds.minX) * pinchScale;
        const mapHeight = (bounds.maxY - bounds.minY) * pinchScale;
        const fit = Math.min((minimap.width - 8) / mapWidth, (minimap.height - 8) / mapHeight);
        return {
          zoom: pinchScale,
          box: minimap.getContext('2d').viewportRect,
          expected: [
            (minimap.width - mapWidth * fit) / 2 + (view.left - map.left - bounds.minX * pinchScale) * fit,
            (minimap.height - mapHeight * fit) / 2 + (view.top - map.top - bounds.minY * pinchScale) * fit,
            canvas.clientWidth * fit,
            canvas.clientHeight * fit
          ]
        };
      });
      const assertMatchesCanvas = ({ box, expected }) => {
        assert.ok(box?.every((value, i) => Math.abs(value - expected[i]) < 0.5), JSON.stringify({ box, expected }));
      };
      const initial = await read();
      assertMatchesCanvas(initial);
      await preview.mouse.move(330, 260);
      await preview.mouse.wheel(0, -200);
      await preview.waitForFunction(() => pinchScale > 1);
      const zoomedIn = await read();
      assertMatchesCanvas(zoomedIn);
      assert.ok(zoomedIn.box[2] < initial.box[2]);

      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 230, y: 260 }, { x: 430, y: 260 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 280, y: 260 }, { x: 380, y: 260 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(() => pinchScale < 1);
      const zoomedOut = await read();
      assertMatchesCanvas(zoomedOut);
      assert.ok(zoomedOut.box[2] > initial.box[2]);

      const minimap = await preview.locator('#minimapCanvas').boundingBox();
      const x = minimap.x + 55, y = minimap.y + 32;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x + 14, y + 10, { steps: 4 });
      await preview.mouse.up();
      const panned = await read();
      assertMatchesCanvas(panned);
      assert.ok(Math.abs(panned.box[0] - zoomedOut.box[0] - 14) < 1);
      assert.ok(Math.abs(panned.box[1] - zoomedOut.box[1] - 10) < 1);
    } finally {
      await preview.close();
    }
  });

  test('minimap dragging respects the map bounds when zoomed out', async () => {
    const preview = await browser.newPage({ viewport: { width: 720, height: 560 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Minimap bounds', nodes: [
          { id: 4282, titleHtml: 'Root', x: 200, y: 200 },
          { id: 4283, parentId: 4282, titleHtml: 'Distant note', x: 1900, y: 1450 },
          { id: 4284, parentId: 4282, titleHtml: 'Folded branch', x: 400, y: 370, folded: true },
          { id: 4285, parentId: 4284, titleHtml: 'Hidden left note', side: 'left', x: -850, y: 370 }
        ] });
        restoreJmmViewport({ zoom: 0.65, originX: 1050, originY: 800, centerX: 900, centerY: 800 });
      });
      await preview.getByRole('button', { name: 'Minimap', exact: true }).tap();
      const drag = async (dx, dy) => {
        const box = await preview.locator('#minimapCanvas').boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await preview.mouse.move(x, y);
        await preview.mouse.down();
        await preview.mouse.move(x + dx, y + dy, { steps: 4 });
        await preview.mouse.up();
      };
      const read = () => preview.evaluate(() => {
        const view = readJmmViewport();
        const bounds = nodeMapBounds(nodes.filter(node => node.el.isConnected));
        return { ...view, bounds, width: canvas.clientWidth / view.zoom };
      });
      const before = await read();
      assert.equal(before.bounds.minX, 200);
      await drag(-75, 0);
      const left = await read();
      assert.ok(Math.abs(left.centerX - left.width / 2 - left.bounds.minX) * left.zoom <= 1,
        `Viewport left edge ${left.centerX - left.width / 2} should match map left edge ${left.bounds.minX}`);
      assert.equal(left.centerY, before.centerY);

      await drag(75, 0);
      const right = await read();
      assert.ok(Math.abs(right.centerX + right.width / 2 - right.bounds.maxX) * right.zoom <= 1);

      await preview.evaluate(() => {
        const { minX, maxX, minY, maxY } = nodeMapBounds(nodes.filter(node => node.el.isConnected));
        restoreJmmViewport({ zoom: 0.3, originX: 0, originY: 0,
          centerX: (minX + maxX) / 2 + 240, centerY: (minY + maxY) / 2 + 250 });
      });
      await drag(-60, 25);
      const fit = await read();
      assert.ok(Math.abs(fit.centerX - (fit.bounds.minX + fit.bounds.maxX) / 2) * fit.zoom <= 1);
      assert.ok(Math.abs(fit.centerY - (fit.bounds.minY + fit.bounds.maxY) / 2) * fit.zoom <= 1);
    } finally {
      await preview.close();
    }
  });

  test('Tab selects the new child in the current shadow branch at zoom', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      const shadowParentId = await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Query shadows',
          nodes: [
            { id: 4050, titleHtml: 'Root' },
            { id: 4051, parentId: 4050, titleHtml: 'Review report', context: 'work' },
            { id: 4052, parentId: 4051, titleHtml: 'Description' },
            { id: 4053, parentId: 4050, titleHtml: 'Query: work tasks', side: 'left', query: 'context:work', shadowView: true }
          ]
        });
        const parent = nodes.find(n => n._isShadow && n._sourceId === 4052);
        restoreJmmViewport({
          zoom: 1.5, originX: parent.x, originY: parent.y,
          centerX: parent.x + nodeW(parent) / 2, centerY: parent.y + nodeH(parent) / 2
        });
        selectAndPan(parent);
        return parent.id;
      });
      await mapPage.keyboard.press('Tab');
      const inserted = await mapPage.evaluate(() => ({
        id: selected.id, parent: selected.parent?.id, source: selected._source?.id,
        sourceParent: selected._source?.parent?.id, side: selected.side
      }));
      assert.equal(inserted.parent, shadowParentId);
      assert.equal(inserted.sourceParent, 4052);
      assert.equal(inserted.side, 'left');
      await mapPage.waitForFunction(id => {
        if (selected?.id !== id) return false;
        const elements = [selected.el.querySelector('.titlebar'), document.getElementById('btnAddChild'),
          document.getElementById('btnAddSibling')];
        const viewport = canvas.getBoundingClientRect();
        return elements.map(el => el.getBoundingClientRect()).every(rect => rect.width && rect.height
          && rect.left >= viewport.left && rect.right <= viewport.left + canvas.clientWidth
          && rect.top >= viewport.top && rect.bottom <= viewport.top + canvas.clientHeight);
      }, inserted.id);
      assert.equal(await mapPage.evaluate(() => pinchScale), 1.5);
      await mapPage.keyboard.press('Control+z');
      assert.equal(await mapPage.evaluate(() => selected.id), shadowParentId);
      assert.equal(await mapPage.evaluate(ids => nodes.some(n => ids.includes(n.id)), [inserted.id, inserted.source]), false);
      await mapPage.keyboard.press('Control+Shift+z');
      assert.equal(await mapPage.evaluate(() => selected.id), inserted.id);
      await mapPage.keyboard.press('Tab');
      assert.equal(await mapPage.evaluate(() => selected.parent?.id), inserted.id);
    } finally {
      await mapPage.close();
    }
  });

  test('Enter selects the new sibling in the source or the current shadow view', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
    const selectNode = id => mapPage.evaluate(id => selectAndPan(nodes.find(n => n.id === id)), id);
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      const views = await mapPage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Sibling selection in query views',
          nodes: [
            { id: 4060, titleHtml: 'Root' },
            { id: 4061, parentId: 4060, titleHtml: 'Review report', context: 'work' },
            { id: 4062, parentId: 4061, titleHtml: 'Description' },
            { id: 4063, parentId: 4061, titleHtml: 'Details' },
            { id: 4064, parentId: 4060, titleHtml: 'Today', side: 'left' },
            { id: 4065, parentId: 4060, titleHtml: 'Left work view', side: 'left', query: 'context:work', shadowView: true },
            { id: 4066, parentId: 4060, titleHtml: 'Right work view', query: 'context:work', shadowView: true },
            { id: 4067, parentId: 4060, titleHtml: 'Sibling template' },
            { id: 4068, parentId: 4060, titleHtml: 'Sibling results', side: 'left', query: 'title:sibling', shadowView: true }
          ]
        });
        return {
          description: nodes.find(n => n._sourceId === 4062 && n.side === 'left').id,
          report: nodes.find(n => n._sourceId === 4061 && n.side === 'left').id,
          template: nodes.find(n => n._sourceId === 4067 && n.parent.id === 4068).id
        };
      });
      await selectNode(4064);
      await mapPage.keyboard.press('Enter');
      assert.deepEqual(await mapPage.evaluate(() => [
        selected.side, selected.parent.children[selected.parent.children.indexOf(selected) - 1].id
      ]), ['left', 4064]);

      await selectNode(views.description);
      await mapPage.evaluate(() => {
        restoreJmmViewport({
          zoom: 1.5, originX: selected.x, originY: selected.y,
          centerX: selected.x + nodeW(selected) / 2, centerY: selected.y + nodeH(selected) / 2
        });
      });
      await mapPage.keyboard.press('Enter');
      const inserted = await mapPage.evaluate(() => {
        const source = selected._source;
        return {
          id: selected.id, sourceId: source.id, side: selected.side,
          sourceOrder: source.parent.children.map(n => n.id),
          mirroredOrders: nodes.filter(n => n._source === source.parent).map(n => ({
            side: n.side, order: n.children.map(child => child._sourceId)
          }))
        };
      });
      assert.equal(inserted.side, 'left');
      assert.deepEqual(inserted.sourceOrder, [4062, inserted.sourceId, 4063]);
      assert.deepEqual(inserted.mirroredOrders, ['left', 'right'].map(side => ({
        side, order: [4062, inserted.sourceId, 4063]
      })));
      await mapPage.waitForFunction(id => {
        if (selected?.id !== id) return false;
        const title = selected.el.querySelector('.titlebar').getBoundingClientRect();
        const viewport = canvas.getBoundingClientRect();
        return title.left >= viewport.left && title.right <= viewport.left + canvas.clientWidth
          && title.top >= viewport.top && title.bottom <= viewport.top + canvas.clientHeight;
      }, inserted.id);
      assert.equal(await mapPage.evaluate(() => pinchScale), 1.5);
      await mapPage.keyboard.press('Control+z');
      assert.equal(await mapPage.evaluate(id => nodes.some(n => n.id === id || n._sourceId === id), inserted.sourceId), false);
      await mapPage.keyboard.press('Control+Shift+z');
      assert.equal(await mapPage.evaluate(() => selected.id), inserted.id);

      await selectNode(views.description);
      await mapPage.keyboard.press('Shift+Enter');
      const before = await mapPage.evaluate(() => ({ id: selected.id, source: selected._source?.id }));
      const reportOrder = () => mapPage.evaluate(() => [
        nodes.find(n => n.id === 4061).children.map(n => n.id),
        ...nodes.filter(n => n._sourceId === 4061).map(n => n.children.map(child => child._sourceId))
      ]);
      const expectedOrder = [before.source, 4062, inserted.sourceId, 4063];
      assert.deepEqual(await reportOrder(), Array(3).fill(expectedOrder));
      assert.equal(await mapPage.evaluate(() => selected.side), 'left');
      await mapPage.keyboard.press('Control+z');
      assert.deepEqual(await reportOrder(), Array(3).fill(expectedOrder.slice(1)));
      await mapPage.keyboard.press('Control+Shift+z');
      assert.deepEqual(await reportOrder(), Array(3).fill(expectedOrder));
      assert.equal(await mapPage.evaluate(() => selected.id), before.id);

      await selectNode(views.report);
      await mapPage.keyboard.press('Enter');
      assert.deepEqual(await mapPage.evaluate(() => [
        !!selected._isShadow, selected.parent.id, selected._source?.context,
        selected._source?.parent.children[selected._source.parent.children.indexOf(selected._source) - 1].id
      ]), [true, 4065, 'work', 4061]);

      await selectNode(views.template);
      await mapPage.keyboard.press('Enter');
      const projected = await mapPage.evaluate(() => ({
        view: selected.parent.id, source: selected._source?.id
      }));
      assert.equal(projected.view, 4068);
      assert.ok(projected.source);
      await mapPage.keyboard.press('Control+z');
      assert.equal(await mapPage.evaluate(() => selected.id), 4068);
      await mapPage.keyboard.press('Control+Shift+z');
      assert.equal(await mapPage.evaluate(() => selected._source?.id), projected.source);
    } finally {
      await mapPage.close();
    }
  });

  test('select shows add buttons', async () => {
    await page.click('.node');
    await page.waitForTimeout(200);
    const d = await page.$eval('#btnAddChild', el => el.style.display);
    if (d === 'none') throw new Error('button hidden');
  });
  test('deselect hides buttons', async () => {
    await page.click('#canvas');
    await page.waitForTimeout(100);
    const d = await page.$eval('#btnAddChild', el => el.style.display);
    if (d !== 'none') throw new Error('button still visible');
  });
  test('the add buttons follow the selection when a branch folds', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: 900, height: 740 }, isMobile: touch, hasTouch: touch
      });
      try {
        await preview.goto(MAP_URL);
        await preview.evaluate(() => {
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 8600, titleHtml: 'List', branchLayout: 'list', x: 240, y: 220 },
            { id: 8601, parentId: 8600, titleHtml: 'Fold this branch' },
            { id: 8602, parentId: 8601, titleHtml: 'First child' },
            { id: 8603, parentId: 8601, titleHtml: 'Second child' },
            { id: 8604, parentId: 8600, titleHtml: 'Neighbor' }
          ] });
        });
        const press = locator => locator[touch ? 'tap' : 'click']();
        const pill = label => preview.locator('.title').getByText(label, { exact: true });
        const fold = preview.locator('.node').filter({ has: pill('Fold this branch') }).locator('.fold');
        await press(pill('Neighbor'));
        const before = await preview.evaluate(() => selected.el.getBoundingClientRect().top);
        await press(fold);
        await preview.waitForFunction(top => {
          const pill = selected.el.querySelector('.titlebar').getBoundingClientRect();
          const child = document.getElementById('btnAddChild').getBoundingClientRect();
          const sibling = document.getElementById('btnAddSibling').getBoundingClientRect();
          const moving = selected.el.getAnimations().some(animation => animation.transitionProperty === 'transform');
          return selected.id === 8604 && !moving && pill.top < top - 60
            && child.width > 0 && sibling.width > 0
            && Math.abs(child.top + child.height / 2 - (pill.top + pill.height / 2)) <= 1
            && Math.abs(sibling.top - pill.bottom - 6) <= 1;
        }, before, { timeout: 4000 });

        await press(fold);
        await press(pill('First child'));
        await press(fold);
        const selection = await preview.evaluate(() => ({
          id: selected.id, visible: selected.el.isConnected,
          childMounted: nodes.find(node => node.id === 8602).el.isConnected
        }));
        assert.deepEqual(selection, { id: 8601, visible: true, childMounted: false });
        await preview.locator('#btnAddChild').waitFor();
        await preview.locator('#btnAddSibling').waitFor();
      } finally {
        await preview.close();
      }
    }
  });

  test('deleting a query source moves the add buttons off its removed shadow', async () => {
    const preview = await browser.newPage({ viewport: { width: 950, height: 740 } });
    try {
      await preview.goto(MAP_URL);
      const shadowId = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8610, titleHtml: 'Root', x: 240, y: 260 },
          { id: 8611, parentId: 8610, titleHtml: 'Query', query: 'context:test', shadowView: true },
          { id: 8612, parentId: 8610, titleHtml: 'Source', context: 'test' }
        ] });
        const shadow = nodes.find(node => node._isShadow);
        select(shadow);
        return shadow.id;
      });
      const selectionId = () => preview.evaluate(() => selected?.id ?? null);
      assert.equal(await selectionId(), shadowId);
      await preview.locator('#btnAddChild').waitFor();
      await preview.evaluate(() => deleteNodeWithUndo(nodes.find(node => node.id === 8612)));
      assert.equal(await selectionId(), 8611);
      assert.equal(await preview.evaluate(id => nodes.some(node => node.id === id), shadowId), false);
      await preview.waitForFunction(() => {
        const pill = selected.el.querySelector('.titlebar').getBoundingClientRect();
        const child = document.getElementById('btnAddChild').getBoundingClientRect();
        const sibling = document.getElementById('btnAddSibling').getBoundingClientRect();
        return child.width > 0 && sibling.width > 0
          && Math.abs(child.top + child.height / 2 - (pill.top + pill.height / 2)) <= 1
          && Math.abs(sibling.top - pill.bottom - 6) <= 1;
      });
      await preview.evaluate(() => deleteNodeWithUndo(nodes[0]));
      assert.equal(await selectionId(), null);
      assert.equal(await preview.locator('#btnAddChild').isHidden(), true);
      assert.equal(await preview.locator('#btnAddSibling').isHidden(), true);
    } finally {
      await preview.close();
    }
  });
  test('selected node has white border', async () => {
    await page.click('.node');
    const border = await page.$eval('.node.selected', el => getComputedStyle(el).borderColor);
    if (!border.includes('255')) throw new Error('not white: ' + border);
  });

  // === Add Child/Sibling ===
  test('new nodes inherit their creator settings and replace the default title on first edit', async () => {
    const preview = await browser.newPage({ viewport: { width: 1050, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8520, titleHtml: 'Parent', pillShape: 'ellipse', frameShadow: true, layoutMode: 'absolute',
            background: { type: 'color', color: '#dfedff' }, cloud: { shape: 'rect', border: '#3949ab' },
            checkEnabled: true, checked: true, dueDate: '2035-06-15', context: 'work', tags: ['review'],
            name: 'parentData', tableSchema: [{ name: 'value', type: 'number' }], bodyHtml: '<p>Parent text</p>' },
          { id: 8521, parentId: 8520, titleHtml: 'Sibling template', side: 'left', pillShape: 'underline',
            background: { type: 'color', color: '#fff3db' }, checkEnabled: true, checkProgress: true,
            context: 'home', tags: ['planning'], name: 'siblingData', progress: 0.75 },
          { id: 8522, parentId: 8520, titleHtml: 'New node' }
        ] });
        selectAndPan(nodes[0]);
      });
      await preview.keyboard.press('Tab');
      const inherited = id => preview.evaluate(id => {
        const creator = nodes.find(node => node.id === id);
        const child = selected;
        const appearance = ['pillShape', 'titleHidden', 'frameShadow', 'background', 'cloud'];
        const tasks = ['checkEnabled', 'checkProgress', 'checkSummary', 'dueDate', 'context', 'tags'];
        const comparable = value => value == null || value === false ? null : value;
        return {
          settings: [...appearance, 'layoutMode', ...tasks].every(key =>
            JSON.stringify(comparable(child[key])) === JSON.stringify(comparable(creator[key]))),
          independent: ['background', 'cloud', 'tags'].every(key => !creator[key] || child[key] !== creator[key]),
          data: [child.name, child.bodyHtml, child.tableSchema ?? null, child.query ?? null],
          completion: [!!child.checked, child._progress || 0]
        };
      }, id);
      assert.deepEqual(await inherited(8520), {
        settings: true, independent: true, data: ['', '', null, null], completion: [false, 0]
      });
      const title = preview.locator('.node.selected > .titlebar > .title');
      const editor = title.locator('.ProseMirror[contenteditable="true"]');
      const done = preview.getByRole('button', { name: 'Done', exact: true });
      await title.dblclick();
      await preview.waitForFunction(() => window.getSelection().toString() === 'New node');
      await preview.keyboard.insertText('Child notes');
      await done.click();
      assert.equal(await preview.evaluate(() => noteText(selected.titleHtml)), 'Child notes');
      await title.dblclick();
      await editor.waitFor();
      assert.equal(await preview.evaluate(() => window.getSelection().toString()), '');
      await done.click();

      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8521)));
      await preview.keyboard.press('Enter');
      assert.deepEqual(await inherited(8521), {
        settings: true, independent: true, data: ['', '', null, null], completion: [false, 0]
      });
      const newId = await preview.evaluate(() => {
        const id = selected.id;
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        selectAndPan(nodes.find(node => node.id === id));
        return id;
      });
      await preview.keyboard.type('Next task');
      await done.click();
      assert.equal(await title.textContent(), 'Next task');
      assert.equal(await preview.evaluate(id => nodes.find(node => node.id === id).titlePlaceholder, newId), undefined);

      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8522)));
      await title.dblclick();
      await editor.waitFor();
      assert.equal(await preview.evaluate(() => window.getSelection().toString()), '');
    } finally {
      await preview.close();
    }
  });

  test('Calendar adds structured events from the day plus and preserves the surrounding map layout', async () => {
    const page = await browser.newPage({ viewport: { width: 1240, height: 920 }, timezoneId: 'UTC', reducedMotion: 'reduce' });
    page.setDefaultTimeout(8500);
    try {
      await page.clock.setFixedTime(new Date('2028-02-15T12:00:00Z'));
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 9, nodes: [
          { id: 9480, titleHtml: 'Planner', x: 230, y: 160 },
          { id: 9481, parentId: 9480, titleHtml: 'Calendar', calendar: 'index', x: 450, y: 220 },
          { id: 9482, parentId: 9481, titleHtml: 'All months', calendar: 'archive', x: 685, y: 280, folded: false },
          { id: 9483, parentId: 9480, titleHtml: 'Manually positioned', x: 230, y: 435 },
          { id: 9484, titleHtml: 'Another map', x: 652, y: 480 }
        ] });
        selectAndPan(nodes[1]);
      });
      const geometry = () => page.evaluate(() => nodes.filter(node => node.id <= 9484).map(node => [node.id, node.x, node.y]));
      const before = await geometry();
      const launcher = page.getByRole('button', { name: 'Open calendar', exact: true });
      await launcher.click();
      const toolbar = page.getByRole('navigation', { name: 'Calendar month' });
      await toolbar.getByText('February 2028', { exact: true }).waitFor();
      const day = page.locator('#maxOverlay .calendar-day[aria-current="date"]');
      assert.equal(await day.getAttribute('data-calendar-content'), null);
      await day.locator(':scope > .body > .body-content').click();
      await page.getByRole('button', { name: 'Add event', exact: true }).filter({visible: true}).click();
      const form = page.getByRole('dialog', { name: 'Add event' });
      await form.getByLabel('Event title').fill('Prototype review');
      await form.getByLabel('Start time', { exact: true }).fill('10:45');
      await form.getByLabel('Duration in minutes').fill('35');
      await form.getByLabel('Location').fill('Workshop');
      await form.getByLabel('Notes').fill('Bring the test sample.');
      await form.getByRole('button', { name: 'Save event' }).click();
      await day.getByText('Prototype review', { exact: true }).waitFor();
      assert.equal(await day.getAttribute('data-calendar-content'), '');
      assert.match(await day.getByRole('table').innerText(), /10:45/);
      await page.locator('#tbMax').click();
      const full = page.locator('#maxOverlay > .node.calendar-day.maximized');
      assert.match(await full.getByRole('table').innerText(), /35 min[\s\S]*Workshop/);
      const pinned = await full.locator(':scope > .body').evaluate(body => {
        const top = body.querySelector(':scope > .calendar-day-events').getBoundingClientRect();
        const notes = body.querySelector(':scope > .body-content').getBoundingClientRect();
        return top.bottom <= notes.top;
      });
      assert.equal(pinned, true);
      await page.keyboard.press('Escape');
      await toolbar.getByRole('button', { name: 'Next', exact: true }).click();
      await toolbar.getByText('March 2028', { exact: true }).waitFor();
      await toolbar.getByRole('button', { name: 'March 2028, jump to month' }).click();
      const picker = page.getByRole('dialog', { name: 'Jump to month' });
      assert.equal(await picker.getByRole('button', { name: 'March', exact: true }).getAttribute('aria-current'), 'date');
      await picker.getByRole('spinbutton', { name: 'Year' }).fill('2030');
      await picker.getByRole('button', { name: 'November', exact: true }).click();
      await toolbar.getByText('November 2030', { exact: true }).waitFor();
      await toolbar.getByRole('button', { name: 'Today', exact: true }).click();
      await day.getByText('Prototype review', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await launcher.waitFor();
      assert.deepEqual(await geometry(), before);
      await page.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      await launcher.click();
      await day.getByText('Prototype review', { exact: true }).click();
      const edit = page.getByRole('dialog', { name: 'Edit event' });
      assert.equal(await edit.getByLabel('Notes').inputValue(), 'Bring the test sample.');
      page.once('dialog', dialog => dialog.accept());
      await edit.getByRole('button', { name: 'Delete event' }).click();
      await edit.waitFor({ state: 'hidden' });
      assert.equal(await day.getAttribute('data-calendar-content'), null);
    } finally {
      await page.close();
    }
  });

  test('Hosted Google sign-in opens for Drive and Calendar with the published client ID', async () => {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(8500);
    try {
      await page.context().setOffline(false);
      const url = 'https://arietal.github.io/MindNote/';
      let html = await readFile(fileURLToPath(MAP_URL), 'utf8');
      const tag = /(<meta name="mindnote-google-oauth-client-id" content=")([^"]*)"/;
      assert.ok(tag.test(html));
      const expectedId = html.match(tag)[2] || 'mindnote-pages-test.apps.googleusercontent.com';
      html = html.replace(tag, (_, prefix) => prefix + expectedId + '"');
      await page.route(url, route => route.fulfill({ contentType: 'text/html', body: html }));
      await page.addInitScript(() => {
        window.prompt = () => { throw new Error('The published app prompted for a client ID'); };
        window.signIns = [];
        window.google = { accounts: { oauth2: { initTokenClient: options => ({
          requestAccessToken: request => {
            window.signIns.push([options.client_id, options.scope, options.include_granted_scopes, request.prompt]);
            options.callback({ access_token: 'fixture-token', expires_in: 3600 });
          }
        }) } } };
      });
      await page.route('https://www.googleapis.com/**', route => {
        const path = new URL(route.request().url()).pathname;
        const json = path.endsWith('/about') ? { user: { permissionId: 'fixture-account', displayName: 'Fixture' } }
          : path.endsWith('/calendarList') ? { items: [{ id: 'main', summary: 'Fixture calendar', primary: true }] }
          : path.startsWith('/calendar/') ? { items: [] } : { files: [] };
        return route.fulfill({ json });
      });
      await page.goto(url);
      await page.waitForFunction(() => initComplete);
      await page.locator('#tbBack').click();
      const library = page.getByRole('dialog', { name: 'My maps' });
      await library.getByRole('button', { name: 'Google Drive', exact: true }).click();
      await library.getByRole('button', { name: 'Connect Google Drive', exact: true }).click();
      await library.getByRole('button', { name: 'Sync now', exact: true }).waitFor();
      await library.getByRole('button', { name: 'Close', exact: true }).click();
      await page.evaluate(() => {
        localStorage.setItem('mindnote-drive-client', 'previous-client.apps.googleusercontent.com');
        loadJsonData({ schemaVersion: 9, nodes: [{ id: 9460, titleHtml: 'Calendar', calendar: 'index' }] });
        selectAndPan(nodes[0]);
      });
      await page.getByRole('button', { name: 'Open calendar', exact: true }).click();
      await page.getByRole('button', { name: 'Calendars', exact: true }).click();
      const sources = page.getByRole('dialog', { name: 'Calendar sources' });
      await sources.getByRole('button', { name: 'Connect Google Calendar', exact: true }).click();
      await sources.getByRole('checkbox', { name: 'Fixture calendar' }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.signIns), [
        [expectedId, 'https://www.googleapis.com/auth/drive.file', false, 'select_account'],
        [expectedId, 'https://www.googleapis.com/auth/calendar.readonly', false, 'select_account']
      ]);
    } finally {
      await page.close();
    }
  });

  test('Google Calendar shows selected events and reopens its last sync offline', async () => {
    const page = await browser.newPage({ viewport: { width: 1240, height: 920 }, timezoneId: 'UTC', reducedMotion: 'reduce' });
    page.setDefaultTimeout(8500);
    try {
      await page.context().setOffline(false);
      await page.clock.setFixedTime(new Date('2028-02-15T12:00:00Z'));
      await page.route('https://mindnote.test/MindNote.html', route => route.fulfill({ path: fileURLToPath(MAP_URL), contentType: 'text/html' }));
      await page.addInitScript(() => {
        window.google = { accounts: { oauth2: { initTokenClient: options => ({
          requestAccessToken: () => {
            if (options.scope !== 'https://www.googleapis.com/auth/calendar.readonly') throw new Error('Unexpected OAuth scope');
            options.callback({ access_token: 'test-token', expires_in: 3600 });
          }
        }) } } };
        localStorage.setItem('mindnote-drive-client', 'test-client.apps.googleusercontent.com');
      });
      let requests = 0;
      await page.route('https://www.googleapis.com/calendar/v3/**', route => {
        requests++;
        const request = route.request();
        assert.equal(request.method(), 'GET');
        assert.equal(request.headers().authorization, 'Bearer test-token');
        const url = new URL(request.url());
        const data = url.pathname.endsWith('/calendarList') ? { items: [
          { id: 'work', summary: 'Work', primary: true }, { id: 'personal', summary: 'Personal' }
        ] } : { items: [url.pathname.includes('/personal/') ? {
          id: '2', summary: 'Vacation', start: { date: '2028-02-15' }, end: { date: '2028-02-17' }
        } : { id: '1', summary: 'Team stand-up', start: { dateTime: '2028-02-15T09:00:00Z' }, end: { dateTime: '2028-02-15T09:30:00Z' } }] };
        return route.fulfill({ json: data });
      });
      const fixture = { schemaVersion: 9, nodes: [{ id: 9470, titleHtml: 'Calendar', calendar: 'index' }] };
      async function reopen() {
        await page.goto('https://mindnote.test/MindNote.html');
        await page.waitForFunction(() => initComplete);
        await page.evaluate(map => { loadJsonData(map); selectAndPan(nodes[0]); }, fixture);
        await page.getByRole('button', { name: 'Open calendar', exact: true }).click();
      }
      await reopen();
      await page.getByRole('button', { name: 'Calendars', exact: true }).click();
      const sources = page.getByRole('dialog', { name: 'Calendar sources' });
      await sources.getByRole('button', { name: 'Connect Google Calendar' }).click();
      await sources.getByRole('checkbox', { name: 'Personal' }).check();
      await sources.getByRole('button', { name: 'Done', exact: true }).click();
      const testDay = page.locator('#maxOverlay .calendar-day[aria-current="date"]');
      await testDay.getByText('Team stand-up', { exact: true }).waitFor();
      await testDay.getByText('Vacation', { exact: true }).waitFor();
      assert.equal(await page.locator('#maxOverlay .calendar-day').getByText('Vacation', { exact: true }).count(), 2);
      assert.equal(await testDay.getAttribute('data-calendar-content'), '');
      assert.doesNotMatch(await page.evaluate(() => MindMap.prepareJmmSave().content), /Vacation|Team stand-up/);
      const syncedRequests = requests;
      await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { get: () => false }));
      await reopen();
      await testDay.getByText('Team stand-up', { exact: true }).waitFor();
      await testDay.getByText('Vacation', { exact: true }).waitFor();
      assert.equal(requests, syncedRequests);
    } finally {
      await page.close();
    }
  });

  test('Calendar form sends Android reminder writes and reflects changes to the linked event', async () => {
    const page = await browser.newPage({ viewport: { width: 1240, height: 920 }, timezoneId: 'UTC', reducedMotion: 'reduce' });
    page.setDefaultTimeout(8500);
    try {
      await page.clock.setFixedTime(new Date('2028-02-15T12:00:00Z'));
      const url = 'https://mindnote.test/MindNote.html';
      await page.context().setOffline(false);
      // Chrome does not handle the intent URLs that Android's WebView intercepts.
      const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
        .replace("location.href = provider === 'google' ? 'mindnote:calendar-google-connect' : 'mindnote:calendar-system-connect';",
          "queueMicrotask(() => MindMap.finishCalendarAuthorization({ provider, authorized: true }));")
        .replace("location.href = 'mindnote:map-library';", "window.dispatchEvent(new Event('mock-native-map-library'));");
      await page.route(url, route => route.fulfill({ contentType: 'text/html', body: html }));
      await page.goto(url);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 9, nodes: [{ id: 9490, titleHtml: 'Calendar', calendar: 'index' }] });
        selectAndPan(nodes[0]);
        MindMap.enableNativeMapLibrary(null, null);
        MindMap.enableNativeCalendars();
        const mock = window.androidEventsFixture = { requests: [], events: [] };
        window.addEventListener('mock-native-map-library', () => {
          const request = MindMap.getNativeMapLibraryRequest();
          if (!request?.action.startsWith('calendar-system-')) return;
          mock.requests.push(structuredClone(request));
          let result = {};
          if (request.action === 'calendar-system-list') result = { calendars: [
            { id: '1', label: 'Device calendar', primary: true, writable: true },
            { id: '2', label: 'Shared calendar', primary: false, writable: false }
          ] };
          if (request.action === 'calendar-system-events') result = { events: mock.events };
          if (request.action === 'calendar-system-save') {
            mock.events = [{ id: '7', calendarId: request.calendarId, start: request.start, end: request.start + request.event.duration * 60000,
              link: request.key, title: request.event.title, reminder: request.event.reminder, allDay: false,
              notes: request.event.notes, location: request.event.location }];
          }
          if (request.action === 'calendar-system-delete') mock.events = [];
          MindMap.finishNativeMapLibraryRequest(result);
        });
      });
      await page.getByRole('button', { name: 'Open calendar', exact: true }).click();
      await page.getByRole('button', { name: 'Calendars', exact: true }).click();
      const sources = page.getByRole('dialog', { name: 'Calendar sources' });
      await sources.getByRole('button', { name: 'Connect Android calendar' }).click();
      await sources.getByRole('checkbox', { name: 'Device calendar' }).waitFor();
      await sources.getByRole('button', { name: 'Done', exact: true }).click();
      await sources.waitFor({ state: 'hidden' });
      const day = page.locator('#maxOverlay .calendar-day[aria-current="date"]');
      await day.locator(':scope > .body > .body-content').click();
      await page.getByRole('button', { name: 'Add event', exact: true }).filter({ visible: true }).click();
      const form = page.getByRole('dialog', { name: 'Add event' });
      await form.getByLabel('Event title', { exact: true }).fill('Test reminder');
      await form.locator('[name="destination"]').selectOption('1');
      await form.locator('[name="reminder"]').selectOption('15');
      await form.getByRole('button', { name: 'Save event' }).click();
      await day.getByText('Test reminder', { exact: true }).waitFor();
      assert.equal(await day.getByText('Test reminder', { exact: true }).count(), 1);
      const write = await page.evaluate(() => androidEventsFixture.requests.find(request => request.action === 'calendar-system-save'));
      assert.equal(write.calendarId, '1');
      assert.equal(write.event.reminder, 15);
      assert.equal(write.start, Date.parse('2028-02-15T09:00:00Z'));
      assert.ok(write.key.endsWith('/' + write.event.id));
      await page.evaluate(() => { androidEventsFixture.events[0].title = 'Moved in Android'; });
      await page.getByRole('button', { name: 'Calendars', exact: true }).click();
      await sources.getByRole('button', { name: 'Sync now' }).click();
      await sources.getByRole('button', { name: 'Done', exact: true }).click();
      await sources.waitFor({ state: 'hidden' });
      await day.getByText('Moved in Android', { exact: true }).click();
      const edit = page.getByRole('dialog', { name: 'Edit event' });
      assert.equal(await edit.getByLabel('Event title', { exact: true }).inputValue(), 'Moved in Android');
      page.once('dialog', dialog => dialog.accept());
      await edit.getByRole('button', { name: 'Delete event' }).click();
      await edit.waitFor({ state: 'hidden' });
      assert.equal(await day.getAttribute('data-calendar-content'), null);
      assert.equal(await page.evaluate(() => androidEventsFixture.requests.find(request => request.action === 'calendar-system-delete')?.key), write.key);
    } finally {
      await page.close();
    }
  });

  test('Calendar opens the local month and saves day notes, the shared grid, and layered month ink', async () => {
    const options = { offline: true, viewport: { width: 1180, height: 920 }, timezoneId: 'America/Los_Angeles', reducedMotion: 'reduce' };
    const now = new Date('2028-03-01T03:30:00Z');
    const preview = await browser.newPage(options);
    preview.setDefaultTimeout(8500);
    let fresh;
    const calendar = page => page.getByRole('navigation', { name: 'Calendar month' });
    const day = (page, number) => page.locator('#maxOverlay .calendar-day').filter({
      has: page.locator('.title').getByText(String(number), { exact: true })
    });
    const dayBody = note => note.locator(':scope > .body > .body-content');
    const monthInk = page => page.locator('#maxOverlay .calendar-month-body > .body-canvas > svg.body-ink');
    try {
      await preview.clock.setFixedTime(now);
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 9, name: 'Planner', nodes: [{ id: 9130, titleHtml: 'Planner' }] });
        selectAndPan(nodes[0]);
      });
      const add = await preview.locator('#btnAddChild').boundingBox();
      await preview.mouse.move(add.x + add.width / 2, add.y + add.height / 2);
      await preview.mouse.down();
      const menu = preview.locator('.type-menu');
      await menu.getByRole('button', { name: 'More', exact: true }).waitFor();
      await preview.mouse.up();
      await menu.getByRole('button', { name: 'More', exact: true }).click();
      await menu.getByRole('button', { name: 'Calendar', exact: true }).click();
      await calendar(preview).getByText('February 2028', { exact: true }).waitFor();
      assert.equal(await preview.locator('#maxOverlay .calendar-day').count(), 29);
      assert.equal(await day(preview, 29).getAttribute('aria-current'), 'date');
      assert.equal(await day(preview, 29).getAttribute('data-calendar-content'), null);
      assert.equal(await preview.evaluate(() => nodes.find(node => node.calendar === 'archive').folded), true);

      await dayBody(day(preview, 29)).dblclick();
      await preview.locator('#maxOverlay .ProseMirror[contenteditable="true"]').fill('Leap day follow-up.');
      await preview.locator('#tbDone').click();
      assert.equal(await day(preview, 29).getAttribute('data-calendar-content'), '');
      const itemBounds = await preview.evaluate(() => {
        const owner = editorSaved.node.children.find(node => node.calendar === '2028-02-15');
        const spot = visibleBodySpot(owner);
        const embedded = createFloatingAt({ ...spot, y: 210 }, 'label');
        return [embedded.el.getBoundingClientRect().top, owner.el.getBoundingClientRect().bottom];
      });
      assert.ok(itemBounds[0] > itemBounds[1]);
      assert.equal(await day(preview, 15).getAttribute('data-calendar-content'), '');
      assert.equal(await day(preview, 16).getAttribute('data-calendar-content'), null);

      await dayBody(day(preview, 8)).click();
      const resize = await day(preview, 8).locator(':scope > .body > .resize').boundingBox();
      await preview.mouse.move(resize.x + 4, resize.y + 4);
      await preview.mouse.down();
      await preview.mouse.move(resize.x + 23, resize.y + 18, { steps: 5 });
      await preview.mouse.up();
      const sizes = await preview.evaluate(() => {
        const month = editorSaved.node;
        return { size: month.calendarCellSize, days: month.children.map(node => [node.bodyW, node.bodyH]),
          aligned: month.children[0].x === month.children[7].x && month.children[0].y === month.children[1].y };
      });
      assert.ok(sizes.size[0] > 140 && sizes.size[1] > 82);
      assert.deepEqual(sizes.days, Array.from({ length: 29 }, () => sizes.size));
      assert.equal(sizes.aligned, true);

      await calendar(preview).getByRole('button', { name: 'Month ink', exact: true }).click();
      const layerButton = preview.locator('#tbLayers');
      const layers = preview.getByRole('dialog', { name: 'Layers', exact: true });
      await layerButton.click();
      await layers.getByRole('textbox', { name: 'Layer name' }).fill('Across the week');
      await layers.getByRole('button', { name: 'Add layer' }).click();
      await layers.getByRole('button', { name: 'Done', exact: true }).click();
      const overlay = preview.locator('#inkOverlay');
      if (!await overlay.isVisible()) await calendar(preview).getByRole('button', { name: 'Month ink', exact: true }).click();
      await overlay.waitFor();
      const first = await dayBody(day(preview, 8)).boundingBox();
      const last = await dayBody(day(preview, 10)).boundingBox();
      await preview.mouse.move(first.x + first.width / 2, first.y + 15);
      await preview.mouse.down();
      await preview.mouse.move(last.x + last.width / 2, last.y + 20, { steps: 12 });
      await preview.mouse.up();
      await preview.locator('#tbDone').click();
      await monthInk(preview).locator('polyline').waitFor();

      await calendar(preview).getByRole('button', { name: 'Next', exact: true }).click();
      await calendar(preview).getByText('March 2028', { exact: true }).waitFor();
      assert.equal(await monthInk(preview).count(), 0);
      await calendar(preview).getByRole('button', { name: 'Previous', exact: true }).click();
      await calendar(preview).getByRole('button', { name: 'Previous', exact: true }).click();
      await calendar(preview).getByText('January 2028', { exact: true }).waitFor();
      await calendar(preview).getByRole('button', { name: 'Today', exact: true }).click();
      await dayBody(day(preview, 29)).getByText('Leap day follow-up.', { exact: true }).waitFor();
      assert.equal(await monthInk(preview).count(), 1);

      const download = await downloadMapArchive(preview);
      const bytes = await readFile(await download.path());
      fresh = await browser.newPage(options);
      fresh.setDefaultTimeout(8500);
      await fresh.clock.setFixedTime(now);
      await fresh.goto(MAP_URL);
      await fresh.waitForFunction(() => initComplete);
      await fresh.evaluate(encoded => {
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(encoded);
        MindMap.stageNativeJmm('Planner.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('Calendar JMM did not reopen');
      }, bytes.toString('base64'));
      await fresh.getByRole('button', { name: 'Open calendar', exact: true }).click();
      await calendar(fresh).getByText('February 2028', { exact: true }).waitFor();
      assert.equal(await day(fresh, 15).getAttribute('data-calendar-content'), '');
      await dayBody(day(fresh, 29)).getByText('Leap day follow-up.', { exact: true }).waitFor();
      assert.deepEqual(await fresh.evaluate(() => editorSaved.node.calendarCellSize), sizes.size);
      await monthInk(fresh).locator('polyline').waitFor();
      await fresh.locator('#tbLayers').click();
      await fresh.getByRole('button', { name: 'Hide Across the week', exact: true }).click();
      assert.equal(await monthInk(fresh).count(), 0);
      assert.equal(await fresh.locator('#maxOverlay .calendar-day:visible').count(), 29);
      await fresh.getByRole('button', { name: 'Show Across the week', exact: true }).click();
      await fresh.getByRole('dialog', { name: 'Layers', exact: true }).getByRole('button', { name: 'Done', exact: true }).click();
      await monthInk(fresh).locator('polyline').waitFor();
      assert.equal(await fresh.evaluate(() => nodes.find(node => node.calendar === 'archive').folded), true);
      await calendar(fresh).getByRole('button', { name: 'All months', exact: true }).click();
      assert.deepEqual(await fresh.evaluate(() => selected.children.map(month => month.calendar)), ['2028-01', '2028-02', '2028-03']);
    } finally {
      await fresh?.close();
      await preview.close();
    }
  });

  test('Calendar grid resizing keeps existing and new month ink anchored to the same days', async () => {
    const options = { offline: true, viewport: { width: 1320, height: 980 }, timezoneId: 'UTC', reducedMotion: 'reduce' };
    const preview = await browser.newPage(options);
    preview.setDefaultTimeout(8500);
    let reopened;
    const open = page => page.getByRole('button', { name: 'Open calendar', exact: true }).click();
    const ink = page => page.locator('#maxOverlay .calendar-month-body > .body-canvas > svg.body-ink polyline');
    const now = new Date('2028-02-15T12:00:00Z');
    const alignment = page => ink(page).evaluateAll(strokes => {
      const days = editorSaved.node.children;
      const first = days[0].el.getBoundingClientRect();
      const pitchX = days[1].el.getBoundingClientRect().left - first.left;
      const pitchY = days[7].el.getBoundingClientRect().top - first.top;
      return strokes.map(stroke => {
        const matrix = stroke.getScreenCTM();
        const points = stroke.points;
        return [points.getItem(0), points.getItem(points.numberOfItems - 1)].map(point => {
          const { x, y } = point.matrixTransform(matrix);
          return [(x - first.left) / pitchX, (y - first.top) / pitchY].map(value => Math.round(value * 100) / 100);
        });
      });
    });
    try {
      await preview.clock.setFixedTime(now);
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        // A 1.0.140 month that was already resized before its ink was saved.
        const [width, height] = [168, 96];
        const stroke = (color, y) => inkToSvg([{
          pts: [[8 + 2.5 * (width + 6), 32 + y * (height + 40)], [8 + 4.5 * (width + 6), 32 + (1 + y) * (height + 40)]],
          color, tool: 'pen', width: 4, alpha: .65, dash: '4', penStyle: 'ballpoint'
        }], 1280, 800);
        const layerId = '13000000-0000-4000-8000-000000000001';
        loadJsonData({ schemaVersion: 9, appVersion: '1.0.140', name: 'Calendar alignment', nodes: [
          { id: 9200, calendar: 'index', titleHtml: 'Calendar' },
          { id: 9201, parentId: 9200, calendar: 'archive', titleHtml: 'All months' },
          { id: 9202, parentId: 9201, calendar: '2028-02', bodyType: 'canvas', titleHtml: 'February 2028',
            calendarCellSize: [width, height], bodyHtml: stroke('#2361b8', .62), bodyHiddenLayers: [layerId],
            bodyInkLayers: [{ id: layerId, name: 'Milestones', pages: { 0: stroke('#913bbb', .75) } }] },
          ...Array.from({ length: 29 }, (_, i) => ({ id: 9210 + i, parentId: 9202, titleHtml: String(i + 1), inBody: true,
            isNestedMapRoot: true, calendar: '2028-02-' + String(i + 1).padStart(2, '0') }))
        ] });
        selectAndPan(nodes[0]);
      });
      await open(preview);
      await ink(preview).first().waitFor();
      const old = [[[.5, .62], [2.5, 1.62]]];
      assert.deepEqual(await alignment(preview), old);
      const day = preview.locator('#maxOverlay .calendar-day').nth(7);
      await day.locator(':scope > .body > .body-content').click();
      const grip = await day.locator(':scope > .body > .resize').boundingBox();
      await preview.mouse.move(grip.x + 4, grip.y + 4);
      await preview.mouse.down();
      await preview.mouse.move(grip.x + 50, grip.y + 23, { steps: 5 });
      await preview.waitForFunction(() => editorSaved.node.calendarCellSize[0] > 168);
      assert.deepEqual(await alignment(preview), old);
      await preview.mouse.up();
      const size = () => preview.evaluate(() => editorSaved.node.calendarCellSize);
      const enlarged = await size();
      assert.ok(enlarged[0] > 168 && enlarged[1] > 96);
      await preview.evaluate(() => doUndo());
      assert.deepEqual(await size(), [168, 96]);
      assert.deepEqual(await alignment(preview), old);
      await preview.evaluate(() => doRedo());
      assert.deepEqual(await size(), enlarged);
      assert.deepEqual(await alignment(preview), old);

      const monthInk = preview.getByRole('button', { name: 'Month ink', exact: true });
      await monthInk.click();
      await preview.locator('#tbLayers').click();
      const layers = preview.getByRole('dialog', { name: 'Layers', exact: true });
      await layers.getByRole('button', { name: 'Show Milestones', exact: true }).click();
      await layers.getByRole('button', { name: 'Done', exact: true }).click();
      const legacy = [...old, [[.5, .75], [2.5, 1.75]]];
      assert.deepEqual(await alignment(preview), legacy);
      await monthInk.click();
      await preview.locator('#inkOverlay').waitFor();
      const [first, last] = await preview.evaluate(() => {
        const days = editorSaved.node.children;
        const rect = days[0].el.getBoundingClientRect();
        const pitchX = days[1].el.getBoundingClientRect().left - rect.left;
        const pitchY = days[7].el.getBoundingClientRect().top - rect.top;
        return [[.5, 1.6], [2.5, 2.6]].map(([x, y]) => [rect.left + x * pitchX, rect.top + y * pitchY]);
      });
      await preview.mouse.move(...first);
      await preview.mouse.down();
      await preview.mouse.move(...last, { steps: 12 });
      await preview.mouse.up();
      await preview.locator('#tbDone').click();
      const expected = [legacy[0], [[.5, 1.6], [2.5, 2.6]], legacy[1]];
      assert.deepEqual(await alignment(preview), expected);

      const download = await downloadMapArchive(preview);
      reopened = await browser.newPage(options);
      reopened.setDefaultTimeout(8500);
      await reopened.clock.setFixedTime(now);
      await reopened.goto(MAP_URL);
      await reopened.waitForFunction(() => initComplete);
      const bytes = await readFile(await download.path());
      await reopened.evaluate(encoded => {
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(encoded);
        MindMap.stageNativeJmm('Calendar alignment.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('Calendar JMM did not reopen');
      }, bytes.toString('base64'));
      await open(reopened);
      await ink(reopened).first().waitFor();
      assert.deepEqual(await alignment(reopened), expected);
      assert.equal(await ink(reopened).first().getAttribute('stroke-dasharray'), '4');
      assert.equal(await ink(reopened).last().getAttribute('stroke'), '#913bbb');
    } finally {
      await reopened?.close();
      await preview.close();
    }
  });

  test('Calendar opens while the All months branch is hidden by a fold', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 850 }, offline: true,
      timezoneId: 'UTC', reducedMotion: 'reduce' });
    preview.setDefaultTimeout(8500);
    try {
      await preview.clock.setFixedTime(new Date('2028-02-15T12:00:00Z'));
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 9, nodes: [
          { id: 9410, titleHtml: 'Planner' },
          { id: 9411, parentId: 9410, titleHtml: 'Calendar', calendar: 'index', folded: true },
          { id: 9412, parentId: 9411, titleHtml: 'All months', calendar: 'archive' }
        ] });
        selectAndPan(nodes[1]);
      });
      const launch = preview.getByRole('button', { name: 'Open calendar', exact: true });
      const nav = preview.getByRole('navigation', { name: 'Calendar month' });
      const archiveState = () => preview.evaluate(() => {
        const archive = nodes.find(node => node.calendar === 'archive');
        return [archive.parent.folded, archive.folded, archive.el.isConnected];
      });
      assert.deepEqual(await archiveState(), [true, true, false]);
      await launch.click();
      await nav.getByText('February 2028', { exact: true }).waitFor();
      await nav.getByRole('button', { name: 'Next', exact: true }).click();
      await nav.getByText('March 2028', { exact: true }).waitFor();
      assert.deepEqual(await archiveState(), [true, true, false]);
      await preview.keyboard.press('Escape');
      await launch.waitFor();
      assert.deepEqual(await archiveState(), [true, true, false]);
      await launch.click();
      await nav.getByText('February 2028', { exact: true }).waitFor();
      await nav.getByRole('button', { name: 'All months', exact: true }).click();
      assert.deepEqual(await archiveState(), [false, false, true]);
      assert.deepEqual(await preview.evaluate(() => selected.children.map(month => month.calendar)), ['2028-02', '2028-03']);
    } finally {
      await preview.close();
    }
  });

  test('Calendar touch editing keeps the tapped day when the editing toolbar opens', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 393, height: 844 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce', timezoneId: 'UTC' });
    try {
      await preview.clock.setFixedTime(new Date('2028-02-29T12:00:00Z'));
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 9, nodes: [{ id: 9140, titleHtml: 'Calendar', calendar: 'index' },
          { id: 9141, parentId: 9140, titleHtml: 'All months', calendar: 'archive' }] });
        selectAndPan(nodes[0]);
      });
      await preview.getByRole('button', { name: 'Open calendar', exact: true }).tap();
      const day = preview.locator('#maxOverlay .calendar-day[aria-current="date"]');
      const body = day.locator(':scope > .body > .body-content');
      await preview.waitForFunction(() => editorSaved?.node.calendar === '2028-02'
        && editorSaved.node.children.every(node => getComputedStyle(node.el).opacity === '1'));
      const bounds = await body.boundingBox();
      const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
      await preview.touchscreen.tap(x, y);
      await preview.touchscreen.tap(x, y);
      const editor = preview.locator('#maxOverlay .ProseMirror[contenteditable="true"]');
      await editor.waitFor();
      assert.equal(await preview.evaluate(() => editingNode.calendar), '2028-02-29');
      await editor.fill('A note from the phone.');
      await preview.locator('#tbDone').tap();
      await body.getByText('A note from the phone.', { exact: true }).waitFor();
      assert.equal(await day.getAttribute('data-calendar-content'), '');
      const toolbar = preview.getByRole('navigation', { name: 'Calendar month' });
      await toolbar.getByRole('button', { name: 'February 2028, jump to month' }).tap();
      const picker = preview.getByRole('dialog', { name: 'Jump to month' });
      await picker.getByRole('button', { name: 'Next year' }).tap();
      assert.equal(await picker.getByRole('spinbutton', { name: 'Year' }).inputValue(), '2029');
      await picker.getByRole('button', { name: 'September', exact: true }).tap();
      await toolbar.getByText('September 2029', { exact: true }).waitFor();
      await toolbar.getByRole('button', { name: 'Today', exact: true }).tap();
      await body.getByText('A note from the phone.', { exact: true }).waitFor();
    } finally {
      await preview.close();
    }
  });

  test('Matrix aligns cards by area and moves and reorders real branches', async () => {
    const preview = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Sprint', nodes: [
        { id: 8580, titleHtml: 'Sprint', name: 'root' },
        { id: 8581, parentId: 8580, titleHtml: 'Inbox', name: 'inbox', side: 'left',
          pillColors: { outline: '#526386', background: '#edf3ff' } },
        { id: 8582, parentId: 8580, titleHtml: 'In Progress' },
        { id: 8583, parentId: 8580, titleHtml: 'Done' },
        { id: 8584, parentId: 8580, titleHtml: 'Deferred', name: 'deferred',
          pillColors: { outline: '#765589', background: '#f4edf8' } },
        { id: 8590, parentId: 8581, titleHtml: 'Inspect samples', side: 'left',
          bodyHtml: '<p>Check the supporting documents.</p>', bodyW: 250, bodyH: 126, rolledUp: false,
          pillColors: { background: 'auto' } },
        { id: 8591, parentId: 8581, titleHtml: 'Review photos' },
        { id: 8592, parentId: 8582, titleHtml: 'Update report' },
        { id: 8593, parentId: 8582, titleHtml: 'Measure tolerances' },
        { id: 8594, parentId: 8590, titleHtml: 'Measurement notes', name: 'measurement_notes', side: 'right' }
      ] }));
      await preview.evaluate(() => showNodeSettings(nodes[0]));
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      await properties.getByRole('tab', { name: 'Layout' }).click();
      await properties.getByRole('combobox', { name: 'Branch layout' }).selectOption('matrix');
      await properties.getByRole('button', { name: 'Apply', exact: true }).click();
      const lanes = preview.locator('#edges > .matrix-lane');
      assert.equal(await lanes.count(), 4);
      const rectangles = await lanes.evaluateAll(items => items.map(item => ({
        x: item.x.baseVal.value, y: item.y.baseVal.value,
        width: item.width.baseVal.value, height: item.height.baseVal.value
      })));
      assert.ok(rectangles.slice(1).every((rect, index) =>
        rect.y === rectangles[0].y && rect.height === rectangles[0].height
        && rect.x > rectangles[index].x + rectangles[index].width));
      const alignment = await preview.evaluate(() => {
        const rect = id => nodes.find(node => node.id === id);
        return {
          first: [rect(8590).y, rect(8592).y], second: [rect(8591).y, rect(8593).y],
          bottom: rect(8590).y + nodeH(rect(8590)), nestedY: rect(8594).y
        };
      });
      assert.equal(alignment.first[0], alignment.first[1]);
      assert.equal(alignment.second[0], alignment.second[1]);
      assert.ok(alignment.second[0] > alignment.bottom && alignment.second[0] > alignment.nestedY);
      await preview.evaluate(() => {
        const bounds = nodeMapBounds();
        restoreJmmViewport({ zoom: 0.95, originX: 0, originY: 0,
          centerX: (bounds.minX + bounds.maxX) / 2, centerY: (bounds.minY + bounds.maxY) / 2 });
      });
      const dragToLane = async (name, id, where) => {
        await preview.waitForFunction(() => !nodes.some(node =>
          node.el.isConnected && node.el.getAnimations().some(animation => animation.playState === 'running')));
        const title = preview.locator('.titlebar > .title').getByText(name, { exact: true });
        const target = preview.locator(`[data-matrix-column="${id}"]`);
        await target.waitFor();
        const start = await title.boundingBox();
        const lane = await target.boundingBox();
        await preview.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
        await preview.mouse.down();
        await preview.mouse.move(lane.x + lane.width * where, lane.y + lane.height * .7, { steps: 9 });
        assert.equal(await preview.locator('.matrix-drop-marker').count(), 1);
        await preview.mouse.up();
      };
      const state = () => preview.evaluate(() => {
        const card = nodes.find(node => node.id === 8590);
        return {
          columns: nodes[0].children.map(node => node.id), parent: card.parent.id,
          background: pillColorFor(card, 'background'), nested: card.children.map(child => child.id),
          deferred: evalFormula('COLLECT(CHILDREN($deferred),GETVALUE($_,"title"))', namedFormulaNodes(nodes), nodes[0])
        };
      });
      await dragToLane('Inspect samples', 8584, .5);
      assert.deepEqual(await state(), {
        columns: [8581, 8582, 8583, 8584], parent: 8584, background: '#f4edf8',
        nested: [8594], deferred: ['Inspect samples']
      });
      await preview.evaluate(() => doUndo());
      assert.equal((await state()).parent, 8581);
      assert.equal((await state()).background, '#edf3ff');
      await preview.evaluate(() => doRedo());
      assert.equal((await state()).parent, 8584);
      await dragToLane('Deferred', 8582, .12);
      assert.deepEqual((await state()).columns, [8581, 8584, 8582, 8583]);
      await preview.keyboard.press('Shift+ArrowLeft');
      assert.deepEqual((await state()).columns, [8584, 8581, 8582, 8583]);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual((await state()).columns, [8584, 8581, 8582, 8583]);
      assert.equal((await state()).parent, 8584);
      assert.equal(await lanes.count(), 4);
      await preview.evaluate(() => nodes.find(node => node.id === 8581).el.querySelector(':scope > .fold').click());
      await dragToLane('Inspect samples', 8581, .5);
      assert.deepEqual(await preview.evaluate(() => {
        const moved = nodes.find(node => node.id === 8590);
        return [moved.parent.id, moved.parent.folded, moved.el.isConnected, selected.id];
      }), [8581, true, false, 8581]);
    } finally {
      await preview.close();
    }
  });

  test('Matrix lanes stay enclosed by rectangular clouds as the branch changes height', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 750 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Sprint', nodes: [
        { id: 8604, titleHtml: 'Projects', cloud: { shape: 'rect' } },
        { id: 8605, parentId: 8604, titleHtml: 'Kanban', branchLayout: 'matrix', cloud: { shape: 'rect' } },
        { id: 8606, parentId: 8605, titleHtml: 'Inbox' },
        { id: 8607, parentId: 8605, titleHtml: 'Done' },
        { id: 8608, parentId: 8606, titleHtml: 'Inspect cover',
          bodyHtml: '<p>Check the hinges.</p>', bodyW: 225, bodyH: 155, rolledUp: true }
      ] }));
      const cloud = preview.locator('#clouds > [data-cloud-node="8605"]');
      const height = () => cloud.evaluate(path => path.getBBox().height);
      const checkPadding = async () => {
        const margins = await preview.evaluate(() => {
          const lanes = [...edgesSvg.querySelectorAll('.matrix-lane')].map(lane => lane.getBBox());
          if (lanes.length !== 2) throw new Error('Expected both Matrix columns');
          return [8604, 8605].flatMap(id => {
            const outline = document.querySelector(`#clouds > [data-cloud-node="${id}"]`).getBBox();
            return lanes.map(lane => [
              lane.x - outline.x, lane.y - outline.y,
              outline.x + outline.width - lane.x - lane.width,
              outline.y + outline.height - lane.y - lane.height
            ]);
          });
        });
        assert.ok(margins.flat().every(margin => margin >= 8), JSON.stringify(margins));
      };
      await checkPadding();
      const collapsedBody = await height();
      await preview.evaluate(() => {
        nodes.find(node => node.id === 8608).setRolled(false, { animate: false });
        renderMapLayout();
      });
      assert.ok(await height() > collapsedBody);
      await checkPadding();
      await preview.evaluate(() => nodes.find(node => node.id === 8605).el.querySelector(':scope > .fold').click());
      assert.equal(await preview.locator('#edges > .matrix-lane').count(), 0);
      assert.ok(await height() < collapsedBody);
      await preview.evaluate(() => nodes.find(node => node.id === 8605).el.querySelector(':scope > .fold').click());
      await checkPadding();
    } finally {
      await preview.close();
    }
  });

  test('Matrix board clouds stay separated and follow the map root during a drag between maps', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 750 }, reducedMotion: 'reduce' });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Project boards', nodes: [
        { id: 8689, titleHtml: 'Other map', x: 200, y: 630 },
        { id: 8690, titleHtml: 'Projects', x: 420, y: 100 },
        { id: 8691, parentId: 8690, titleHtml: 'Research', branchLayout: 'matrix', cloud: { shape: 'rect' } },
        { id: 8692, parentId: 8691, titleHtml: 'Inbox', cloud: { shape: 'rect' } },
        { id: 8693, parentId: 8691, titleHtml: 'Done', cloud: { shape: 'rect' } },
        { id: 8694, parentId: 8692, titleHtml: 'Read results', bodyHtml: '<p>Review the measurements.</p>',
          bodyW: 250, bodyH: 155, rolledUp: true },
        { id: 8695, parentId: 8690, titleHtml: 'Build', branchLayout: 'matrix', cloud: { shape: 'rect' } },
        { id: 8696, parentId: 8695, titleHtml: 'Inbox' },
        { id: 8697, parentId: 8695, titleHtml: 'Done' },
        { id: 8698, parentId: 8697, titleHtml: 'Prepare prototype' }
      ] }));
      const gap = (first, second, axis) => preview.evaluate(({ first, second, axis }) => {
        const box = id => document.querySelector(`#clouds > [data-cloud-node="${id}"]`).getBBox();
        const a = box(first);
        const b = box(second);
        return b[axis] - a[axis] - (axis === 'x' ? a.width : a.height);
      }, { first, second, axis });
      assert.ok(await gap(8691, 8695, 'y') > 2, 'Stacked board frames need a visible gap');
      assert.ok(await gap(8692, 8693, 'x') > 2, 'Column clouds need a visible gap');
      await preview.evaluate(() => {
        nodes.find(node => node.id === 8694).setRolled(false, { animate: false });
        layoutHierarchical(nodes[0]);
      });
      assert.ok(await gap(8691, 8695, 'y') > 2, 'Opening a card must make room for the taller board frame');
      await preview.evaluate(() => {
        const root = nodes.find(node => node.id === 8690);
        root.branchLayout = 'top-down';
        layoutHierarchical(nodes[0]);
        selectAndPan(root);
      });
      assert.ok(await gap(8691, 8695, 'x') > 2, 'Side-by-side board frames need a visible gap');
      const frames = () => preview.evaluate(() => {
        const moved = nodes.find(node => node.id === 8690);
        return { root: [moved.x, moved.y], stationary: [nodes[0].x, nodes[0].y],
          shapes: [...document.querySelectorAll('#clouds > [data-cloud-node], #edges > .matrix-lane')].map(shape => {
            const { x, y, width, height } = shape.getBBox();
            return [x - moved.x, y - moved.y, width, height].map(value => Math.round(value));
          })
        };
      });
      const before = await frames();
      assert.equal(before.shapes.length, 8);
      const title = preview.locator('#content .title').getByText('Projects', { exact: true });
      const rect = await title.boundingBox();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x + 83, y + 57, { steps: 6 });
      const during = await frames();
      assert.ok(during.root[0] > before.root[0] && during.root[1] > before.root[1]);
      assert.deepEqual(during.stationary, before.stationary);
      assert.deepEqual(during.shapes, before.shapes);
      await preview.mouse.up();
      assert.deepEqual(await frames(), during);
    } finally {
      await preview.close();
    }
  });

  test('Main canvas taskbar long press shows a full map name without toggling or blocking a swipe', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 844 }, offline: true,
      hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
    const name = 'Archive for quarterly research plans and project documentation';
    preview.setDefaultTimeout(8500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(names => {
        loadJsonData({ schemaVersion: 9, nodes: names.map((titleHtml, index) => ({
          id: 9700 + index, titleHtml, x: 100 + index * 420, y: 180
        })) });
        selectAndPan(nodes[0]);
      }, [name, 'Research and measurements', 'Assembly and hardware', 'Documentation and firmware']);
      const taskbar = preview.getByRole('navigation', { name: 'Canvas maps' });
      const open = taskbar.getByRole('button', { name: `${name}, open`, exact: true });
      const minimized = taskbar.getByRole('button', { name: `${name}, minimized`, exact: true });
      const tip = preview.getByRole('tooltip').filter({ hasText: name });
      const visibleMap = () => preview.evaluate(() => nodes[0].el.getClientRects().length > 0);
      const touch = await preview.context().newCDPSession(preview);
      async function hold(button) {
        const rect = await button.boundingBox();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
          { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
        ] });
        await tip.waitFor();
        assert.equal(await tip.textContent(), name);
        const tooltip = await tip.boundingBox();
        assert.ok(tooltip.x >= 0 && tooltip.x + tooltip.width <= 393 && tooltip.y + tooltip.height < rect.y);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await tip.waitFor();
      }
      await hold(open);
      assert.equal(await open.getAttribute('aria-current'), 'true');
      assert.equal(await visibleMap(), true);
      await open.tap();
      await minimized.waitFor();
      assert.equal(await tip.isVisible(), false);
      await hold(minimized);
      assert.equal(await visibleMap(), false);
      await minimized.tap();
      await open.waitFor();
      assert.equal(await open.getAttribute('aria-current'), 'true');

      const bar = await taskbar.boundingBox();
      const y = Math.round(bar.y + bar.height / 2);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 335, y }] });
      for (const x of [290, 245, 200, 155, 110, 65, 20]) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(() => document.getElementById('mapTaskbar').scrollLeft > 45);
      assert.equal(await preview.locator('.map-taskbar-tooltip').count(), 0);
      assert.equal(await open.isVisible(), true);
      assert.equal(await visibleMap(), true);
    } finally {
      await preview.close();
    }
  });

  test('Main canvas taskbar restores maps without overlapping another map or changing branch layout', async () => {
    const preview = await browser.newPage({ viewport: { width: 1050, height: 760 }, offline: true, reducedMotion: 'reduce' });
    const archiveName = 'Archive for quarterly research plans and project documentation';
    preview.setDefaultTimeout(8500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(archiveName => loadJsonData({ schemaVersion: 9, name: 'Desk',
        documentId: 'a4c6e813-7591-47b8-8e2d-6f23795ebc22', nodes: [
          { id: 9670, titleHtml: 'Projects', x: 180, y: 210 },
          { id: 9671, parentId: 9670, titleHtml: 'Work board', x: 410, y: 245, type: 'board',
            boardW: 390, boardH: 210, _manualSize: true, cloud: { board: true },
            boardInk: [{ color: '#443377', width: 2, points: [[20, 45], [60, 70]] }] },
          { id: 9672, parentId: 9671, titleHtml: 'Folded work', x: 540, y: 290, folded: true },
          { id: 9673, parentId: 9672, titleHtml: 'Details', x: 645, y: 322 },
          { id: 9674, titleHtml: 'Reference', x: 960, y: 300 },
          { id: 9675, titleHtml: archiveName, x: 2400, y: 200 }
        ] }), archiveName);
      const position = id => preview.evaluate(id => {
        const node = nodes.find(n => n.id === id);
        return [node.x, node.y];
      }, id);
      const selectNode = id => preview.evaluate(id => selectAndPan(nodes.find(n => n.id === id)), id);
      const minimize = async id => {
        await selectNode(id);
        await preview.locator('.node.selected > .titlebar > .dots').click();
        await preview.getByRole('button', { name: 'Minimize map', exact: true }).click();
      };
      const inView = id => preview.waitForFunction(id => {
        const node = nodes.find(n => n.id === id);
        const box = node.el.querySelector('.titlebar').getBoundingClientRect();
        const view = canvas.getBoundingClientRect();
        return selected === node && box.width > 0 && box.left >= view.left - 1 && box.right <= view.right + 1
          && box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
      }, id);
      const taskbar = preview.getByRole('navigation', { name: 'Canvas maps' });
      const projects = taskbar.getByRole('button', { name: /^Projects,/ });
      const archive = taskbar.getByRole('button', { name: /^Archive for quarterly research/ });
      const archiveShade = () => archive.evaluate(button => getComputedStyle(button).backgroundColor);
      const cloud = preview.locator('#clouds > [data-cloud-node="9671"]');
      const ink = preview.locator('#annLayer polyline[data-anchor="9671"]');
      const before = await Promise.all([9670, 9671, 9672, 9673].map(position));
      assert.equal(await taskbar.getByRole('button', { name: /, open$/ }).count(), 3);
      const archivePosition = await position(9675);
      await archive.hover();
      assert.equal(await archive.getAttribute('title'), archiveName);
      assert.equal(await archive.textContent(), archiveName);
      assert.equal(await archive.locator('.map-taskbar-title').evaluate(label =>
        label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === 'ellipsis'), true);
      const openShade = await archiveShade();
      await archive.click();
      await inView(9675);
      assert.deepEqual(await position(9675), archivePosition);
      assert.equal(await archive.getAttribute('aria-current'), 'true');
      const currentShade = await archiveShade();
      assert.notEqual(currentShade, openShade);
      await archive.press('Enter');
      await taskbar.getByRole('button', { name: `${archiveName}, minimized`, exact: true }).waitFor();
      assert.equal(await archive.getAttribute('title'), archiveName);
      assert.equal(await archive.textContent(), archiveName);
      const minimizedShade = await archiveShade();
      assert.notEqual(minimizedShade, openShade);
      assert.notEqual(minimizedShade, currentShade);
      assert.equal(await archive.evaluate(button => getComputedStyle(button).borderStyle), 'dashed');
      await archive.press('Space');
      await inView(9675);
      assert.deepEqual(await position(9675), archivePosition);
      await selectNode(9671);
      assert.equal(await projects.getAttribute('aria-current'), 'true');
      await preview.locator('.node.selected > .titlebar > .dots').click();
      assert.equal(await preview.getByRole('button', { name: 'Minimize map', exact: true }).count(), 0);
      await projects.click();
      await taskbar.getByRole('button', { name: 'Projects, minimized', exact: true }).waitFor();
      assert.equal(await projects.getAttribute('aria-current'), null);
      assert.equal(await preview.locator('#content .title').getByText('Work board', { exact: true }).isVisible(), false);
      assert.equal(await cloud.count(), 0);
      assert.equal(await ink.isVisible(), false);
      assert.equal(await preview.evaluate(() => {
        multi.add(nodes.find(node => node.id === 9671));
        syncMulti();
        return multi.size;
      }), 0);

      await minimize(9675);
      assert.equal(await taskbar.getByRole('button', { name: /, minimized$/ }).count(), 2);
      assert.equal(await taskbar.getByRole('button', { name: 'Reference, open' }).count(), 1);
      await projects.click();
      await inView(9670);
      assert.deepEqual(await position(9670), before[0]);
      assert.equal(await ink.isVisible(), true);
      await taskbar.getByRole('button', { name: 'Projects, open', exact: true }).waitFor();
      await taskbar.getByRole('button', { name: `${archiveName}, minimized`, exact: true }).waitFor();

      await minimize(9670);
      await selectNode(9674);
      await inView(9674);
      const ref = await preview.locator('.node.selected > .titlebar > .title').boundingBox();
      const x = ref.x + ref.width / 2, y = ref.y + ref.height / 2;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x - 205, y, { steps: 8 });
      await preview.mouse.up();
      const stationary = await position(9674);

      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(data => loadJsonData(data), saved);
      assert.equal(await taskbar.getByRole('button').count(), 3);
      assert.equal(await taskbar.getByRole('button', { name: /, minimized$/ }).count(), 2);
      await projects.press('Enter');
      await inView(9670);
      const restored = await Promise.all([9670, 9671, 9672, 9673].map(position));
      assert.notDeepEqual(restored[0], before[0]);
      assert.deepEqual(await position(9674), stationary);
      assert.deepEqual(restored.map(([x, y]) => [x - restored[0][0], y - restored[0][1]]),
        before.map(([x, y]) => [x - before[0][0], y - before[0][1]]));
      assert.equal(await preview.locator('#content .title').getByText('Details', { exact: true }).isVisible(), false);
      assert.equal(await preview.evaluate(() => {
        const boxes = mainCanvasMapBounds();
        const a = boxes.get(nodes.find(node => node.id === 9670));
        const b = boxes.get(nodes.find(node => node.id === 9674));
        return a.maxX <= b.minX || b.maxX <= a.minX || a.maxY <= b.minY || b.maxY <= a.minY;
      }), true);
      await cloud.waitFor();
      await archive.click();
      await inView(9675);
      assert.equal(await taskbar.getByRole('button', { name: /, open$/ }).count(), 3);
      assert.equal(await archive.getAttribute('aria-current'), 'true');

      await preview.evaluate(() => loadJsonData({ schemaVersion: 9, nodes: [{ id: 9690, titleHtml: 'Single map' }] }));
      assert.equal(await taskbar.isVisible(), false);
      await preview.evaluate(() => createFloatingAt({ x: 480, y: 180, root: nodes[0] }, 'canvas'));
      assert.equal(await taskbar.getByRole('button', { name: /, open$/ }).count(), 2);
      await preview.evaluate(() => doUndo());
      assert.equal(await taskbar.isVisible(), false);
      await minimize(9690);
      await taskbar.getByRole('button', { name: 'Single map, minimized' }).click();
      await inView(9690);
      assert.equal(await taskbar.isVisible(), false);
    } finally {
      await preview.close();
    }
  });

  test('Matrix Entry Form creates a styled card in the chosen column and survives saving', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 750 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Sprint', nodes: [
        { id: 8610, titleHtml: 'Sprint', branchLayout: 'matrix' },
        { id: 8611, parentId: 8610, titleHtml: 'Inbox' },
        { id: 8612, parentId: 8610, titleHtml: 'Ready to test',
          pillColors: { background: '#f3ede2', text: '#573620' } }
      ] }));
      await preview.evaluate(() => showNodeMenu(nodes[0], nodes[0].el.querySelector('.titlebar')));
      await preview.getByRole('button', { name: 'Entry Form', exact: true }).click();
      const dialog = preview.getByRole('dialog', { name: 'Entry Form' });
      const column = dialog.getByRole('combobox', { name: 'Column' });
      assert.deepEqual(await column.locator('option').allTextContents(), ['Inbox', 'Ready to test']);
      await column.selectOption({ label: 'Ready to test' });
      await dialog.getByRole('textbox', { name: 'Card title' }).fill('Inspect <cover>');
      await dialog.getByRole('textbox', { name: 'Body' }).fill('Check the hinges.\nMeasure <2 mm.');
      await dialog.getByRole('button', { name: 'Create card', exact: true }).click();
      const cardState = () => preview.evaluate(() => {
        const card = nodes.find(node => noteText(node.titleHtml) === 'Inspect <cover>');
        if (!card) return null;
        const font = node => getComputedStyle(node.el.querySelector('.title'));
        return {
          parent: card.parent.id, body: card.bodyHtml,
          styles: [pillColorFor(card, 'background'), pillColorFor(card, 'text')],
          shapes: [pillShapeFor(card.parent), pillShapeFor(card)],
          headingStyles: [Number(font(card.parent).fontWeight) >= 700,
            parseFloat(font(card.parent).fontSize) > parseFloat(font(card).fontSize)],
          connectors: edgesSvg.querySelectorAll('path[data-src][data-tgt]').length
        };
      });
      const expected = { parent: 8612, body: '<p>Check the hinges.</p><p>Measure &lt;2 mm.</p>',
        styles: ['#f3ede2', '#573620'], shapes: ['underline', 'rectangle'], headingStyles: [true, true], connectors: 0 };
      assert.deepEqual(await cardState(), expected);
      await preview.evaluate(() => doUndo());
      assert.equal(await cardState(), null);
      await preview.evaluate(() => doRedo());
      assert.deepEqual(await cardState(), expected);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await cardState(), expected);
    } finally {
      await preview.close();
    }
  });

  test('branch layouts inherit through descendants until a node overrides or matches its parent', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8540, titleHtml: 'Root', x: 600, y: 420 },
          { id: 8541, parentId: 8540, titleHtml: 'Right', side: 'right' },
          { id: 8542, parentId: 8540, titleHtml: 'Left', side: 'left' },
          { id: 8543, parentId: 8541, titleHtml: 'Grandchild' },
          { id: 8544, parentId: 8541, titleHtml: 'Other grandchild' },
          { id: 8545, parentId: 8543, titleHtml: 'Leaf' }
        ] });
      });
      const setLayout = async (id, value, action = 'Apply') => {
        await preview.evaluate(id => showNodeSettings(nodes.find(node => node.id === id)), id);
        const properties = preview.getByRole('dialog', { name: 'Node properties' });
        await properties.getByRole('tab', { name: 'Layout' }).click();
        await properties.getByRole('combobox', { name: 'Branch layout' }).selectOption(value);
        await properties.getByRole('button', { name: action, exact: true }).click();
      };
      const boxes = () => preview.evaluate(() => nodes.map(node => ({
        id: node.id, x: node.x, y: node.y, mode: branchLayoutFor(node)
      })).sort((a, b) => a.id - b.id));
      const offsets = async () => {
        const [root, right, left] = await boxes();
        return [right, left].map(child => [child.x - root.x, child.y - root.y]);
      };
      const [root, right, left] = await boxes();
      assert.ok(left.x < root.x && right.x > root.x);
      await setLayout(8540, 'top-down', 'Apply and reflow');
      const hierarchy = await boxes();
      assert.ok(hierarchy.slice(1).every(node => node.y > hierarchy[0].y && node.mode === 'top-down'));
      assert.equal(hierarchy[1].y, hierarchy[2].y);
      assert.notEqual(hierarchy[1].x, hierarchy[2].x);

      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8541)));
      const bar = preview.locator('.node.selected > .titlebar');
      await preview.waitForFunction(() => !selected.el.getAnimations().some(animation => animation.playState === 'running'));
      const start = await bar.boundingBox();
      await preview.mouse.move(start.x + 25, start.y + 16);
      await preview.mouse.down();
      await preview.mouse.move(start.x + 55, start.y + 30, { steps: 5 });
      await preview.mouse.up();
      assert.deepEqual(await boxes(), hierarchy);

      await setLayout(8543, 'list');
      await setLayout(8540, 'vertical');
      const vertical = await boxes();
      assert.ok(vertical[1].y > vertical[0].y && vertical[2].y < vertical[0].y);
      assert.deepEqual(vertical.map(node => node.mode), ['vertical', 'vertical', 'vertical', 'list', 'vertical', 'list']);
      assert.equal(vertical[5].x - vertical[3].x, 22);

      const expectedOffsets = await offsets();
      await setLayout(8540, 'absolute');
      assert.deepEqual(await offsets(), expectedOffsets);
      assert.equal((await boxes())[3].mode, 'list');
      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8541)));
      await preview.waitForFunction(() => !selected.el.getAnimations().some(animation => animation.playState === 'running'));
      const drag = await bar.boundingBox();
      await preview.mouse.move(drag.x + 25, drag.y + 16);
      await preview.mouse.down();
      await preview.mouse.move(drag.x + 95, drag.y + 51, { steps: 5 });
      await preview.mouse.up();
      const dragged = await offsets();
      assert.deepEqual(dragged[0], [expectedOffsets[0][0] + 70, expectedOffsets[0][1] + 35]);
      await setLayout(8543, '');
      assert.ok((await boxes()).every(node => node.mode === 'absolute'));
      await preview.evaluate(() => select(nodes.find(node => node.id === 8540)));
      await preview.keyboard.press('Tab');
      assert.deepEqual(await preview.evaluate(() => [selected.branchLayout, branchLayoutFor(selected)]), [undefined, 'absolute']);

      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.equal(saved.nodes.find(node => node.id === 8540).branchLayout, 'absolute');
      assert.equal(saved.nodes.find(node => node.id === 8543).branchLayout, undefined);
      await preview.evaluate(map => loadJsonData(map), saved);
      assert.deepEqual(await offsets(), dragged);
      await setLayout(8540, 'list');
      const list = await boxes();
      assert.ok(list[2].y > list[1].y);
      assert.equal(list[1].x, list[2].x);
      await setLayout(8540, 'horizontal');
      const horizontal = await boxes();
      assert.ok(horizontal[2].x < horizontal[0].x && horizontal[1].x > horizontal[0].x);
    } finally {
      await preview.close();
    }
  });

  test('rolling a list node reflows the next node even when the pill width stays the same', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 680 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8550, titleHtml: 'List', branchLayout: 'list' },
          { id: 8551, parentId: 8550, titleHtml: 'A', bodyHtml: '<p>Note</p>', rolledUp: false, bodyW: 100, bodyH: 180 },
          { id: 8552, parentId: 8550, titleHtml: 'B' }
        ] });
        selectAndPan(nodes[1]);
      });
      const geometry = () => preview.evaluate(() => {
        const [first, next] = nodes[0].children;
        return { width: first.el.offsetWidth, height: first.el.offsetHeight, spacing: next.y - first.y };
      });
      const open = await geometry();
      assert.equal(open.spacing, open.height + 24);
      await preview.locator('.node.selected > .titlebar > .rollup').click();
      await preview.waitForFunction(() => {
        const [first, next] = nodes[0].children;
        return first.el.classList.contains('rolled') && next.y - first.y === first.el.offsetHeight + 24;
      });
      const rolled = await geometry();
      assert.equal(rolled.width, open.width);
      assert.ok(rolled.spacing < open.spacing);
      await preview.locator('.node.selected > .titlebar > .rollup').click();
      await preview.waitForFunction(spacing => nodes[2].y - nodes[1].y === spacing, open.spacing);
      assert.deepEqual(await geometry(), open);
    } finally {
      await preview.close();
    }
  });

  test('list layout aligns mixed branches by their leftmost edge', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      const positions = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8570, titleHtml: 'List', branchLayout: 'list', x: 300, y: 200 },
          { id: 8571, parentId: 8570, titleHtml: 'First item' },
          { id: 8572, parentId: 8570, titleHtml: 'Vertical branch', branchLayout: 'vertical' },
          { id: 8573, parentId: 8572, titleHtml: 'Left column' },
          { id: 8574, parentId: 8572, titleHtml: 'Right column' },
          { id: 8575, parentId: 8570, titleHtml: 'Horizontal branch', branchLayout: 'horizontal' },
          { id: 8576, parentId: 8575, titleHtml: 'Left child', side: 'left' },
          { id: 8577, parentId: 8570, titleHtml: 'Last item' }
        ] });
        return nodes.map(node => ({ x: node.x, y: node.y, bottom: node.y + node.el.offsetHeight }));
      });
      const [list, first, vertical, leftColumn, rightColumn, horizontal, leftChild, last] = positions;
      assert.equal(first.x, list.x + 22);
      assert.equal(Math.min(vertical.x, leftColumn.x, rightColumn.x), first.x);
      assert.equal(Math.min(horizontal.x, leftChild.x), first.x);
      assert.equal(last.x, first.x);
      assert.ok(vertical.x > first.x && horizontal.x > first.x);
      assert.ok(vertical.y > first.bottom && horizontal.y > Math.max(leftColumn.bottom, rightColumn.bottom));
      assert.ok(last.y > Math.max(horizontal.bottom, leftChild.bottom));
    } finally {
      await preview.close();
    }
  });

  test('automatic title fonts follow depth, allow branch overrides and survive JMM import', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 740 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8560, titleHtml: '<strong><span style="font-size: 22px;">Test title</span></strong>', x: 200, y: 300 },
          ...Array.from({ length: 6 }, (_, i) => ({ id: 8561 + i, parentId: 8560 + i, titleHtml: 'Level ' + (i + 1) }))
        ] });
      });
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      const layout = async id => {
        await preview.evaluate(id => showNodeSettings(nodes.find(node => node.id === id)), id);
        await properties.getByRole('tab', { name: 'Layout' }).tap();
      };
      const mode = properties.getByRole('combobox', { name: 'Font sizing' });
      const apply = () => properties.getByRole('button', { name: 'Apply', exact: true }).tap();
      const styles = () => preview.evaluate(() => nodes.map(node => {
        const title = node.el.querySelector('.title');
        const style = getComputedStyle(title.querySelector('span') || title);
        return [parseFloat(style.fontSize), style.fontFamily];
      }));
      const rootWidth = () => preview.evaluate(() => layoutNodeWidth(nodes[0]));
      const plain = await styles();
      const plainWidth = await rootWidth();
      assert.equal(plain[0][0], 22);
      await layout(8560);
      assert.equal(await mode.inputValue(), 'plain');
      await mode.selectOption('auto');
      const start = properties.getByLabel('Starting size (px)');
      const step = properties.getByLabel('Decrease per level (px)');
      assert.equal(await start.inputValue(), '32');
      assert.equal(await step.inputValue(), '4');
      assert.equal(await properties.getByRole('button', { name: '32 px', exact: true }).getAttribute('aria-pressed'), 'true');
      await properties.getByRole('button', { name: '24 px', exact: true }).tap();
      assert.equal(await start.inputValue(), '24');
      await start.fill('34');
      await step.fill('5');
      const georgia = properties.getByRole('button', { name: 'Georgia', exact: true });
      await georgia.tap();
      assert.equal(await georgia.getAttribute('aria-pressed'), 'true');
      await apply();
      const expected = [34, 29, 24, 19, 15, 15, 15].map(size => [size, 'Georgia, serif']);
      assert.deepEqual(await styles(), expected);
      assert.ok(await rootWidth() > plainWidth);

      await layout(8562);
      assert.equal(await mode.inputValue(), '');
      await mode.selectOption('plain');
      await apply();
      assert.deepEqual(await styles(), [...expected.slice(0, 2), ...plain.slice(2)]);
      await layout(8562);
      await mode.selectOption('');
      await apply();
      assert.deepEqual(await styles(), expected);

      await preview.evaluate(() => {
        MindMap.prepareNativeJmm();
        const archive = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(archive);
        MindMap.stageNativeJmm('Automatic title fonts.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('JMM did not reopen');
        selectAndPan(nodes[0]);
      });
      assert.deepEqual(await styles(), expected);
      await preview.locator('.title').getByText('Test title', { exact: true }).dblclick();
      await preview.locator('#styleBtn').tap();
      const fontRow = preview.getByRole('group', { name: 'Font size', exact: true });
      assert.match(await fontRow.locator('.seg-label').innerText(), /34 px/);
      assert.equal(await fontRow.getByRole('button', { name: '18 px' }).isDisabled(), true);
      await preview.getByRole('button', { name: 'Done', exact: true }).tap();
      await layout(8560);
      await mode.selectOption('plain');
      await apply();
      assert.deepEqual(await styles(), plain);
    } finally {
      await preview.close();
    }
  });

  test('new maps have a prominent root and edge taper follows the depth of each branch', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    try {
      await preview.goto(MAP_URL);
      await preview.locator('#tbBack').click();
      const manager = preview.getByRole('dialog', { name: 'My maps' });
      await manager.getByRole('button', { name: 'New map', exact: true }).click();
      await manager.getByLabel('Map name').fill('Tapered map');
      await manager.getByRole('button', { name: 'Create', exact: true }).click();
      await manager.waitFor({ state: 'hidden' });
      const rootTitle = preview.locator('.node > .titlebar .title strong span').getByText('Tapered map');
      assert.deepEqual(await rootTitle.evaluate(title => {
        const style = getComputedStyle(title);
        return [style.fontSize, style.fontWeight];
      }), ['22px', '700']);
      const { root, first, second } = await preview.evaluate(() => {
        const root = nodes[0];
        addChildOfType('normal', root);
        addChildOfType('normal', root);
        return { root: root.id, first: root.children[0].id, second: root.children[1].id };
      });
      const stroke = (from, to) => preview.locator(`#edges [data-src="${from}"][data-tgt="${to}"][data-implicit]`);
      const width = async (from, to) => Number(await stroke(from, to).getAttribute('stroke-width'));
      assert.equal(await width(root, first), 4);
      assert.equal(await width(root, second), 4);
      assert.equal(await stroke(root, first).getAttribute('stroke'), 'transparent');

      const grandchild = await preview.evaluate(id => {
        addChildOfType('normal', nodes.find(node => node.id === id));
        return selected.id;
      }, first);
      assert.equal(await width(root, first), 6);
      assert.equal(await width(root, second), 4);
      assert.equal(await width(first, grandchild), 4);
      await preview.evaluate(() => doUndo());
      assert.equal(await width(root, first), 4);
      await preview.evaluate(() => doRedo());
      assert.equal(await width(root, first), 6);

      await preview.evaluate(() => {
        for (let i = 0; i < 9; i++) addChildOfType('normal', selected);
      });
      assert.equal(await width(root, first), 20);
      assert.equal(await width(root, second), 4);
      await preview.evaluate(() => showNodeSettings(nodes[0]));
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      await properties.getByRole('tab', { name: 'Layout' }).click();
      await properties.getByRole('combobox', { name: 'Edge style' }).selectOption('plain');
      await properties.getByRole('button', { name: 'Apply', exact: true }).click();
      assert.equal(await width(root, first), 2);
      assert.notEqual(await stroke(root, first).getAttribute('stroke'), 'transparent');
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.equal(saved.nodes[0].branchEdgeStyle, 'plain');
      assert.match(saved.nodes[0].titleHtml, /font-size: 22px/);
    } finally {
      await preview.close();
    }
  });

  test('add child creates node', async () => {
    await page.click('.node');
    const before = (await page.$$('.node')).length;
    await page.click('#btnAddChild');
    await page.waitForTimeout(300);
    if ((await page.$$('.node')).length !== before + 1) throw new Error('not added');
  });
  test('add sibling creates node', async () => {
    await page.evaluate(() => {
      const child = nodes[0].children[0];
      if (child) { multi.clear(); multi.add(child); syncMulti(); }
    });
    await page.waitForTimeout(200);
    const before = (await page.$$('.node')).length;
    await page.click('#btnAddSibling');
    await page.waitForTimeout(300);
    if ((await page.$$('.node')).length <= before) throw new Error('sibling not added');
  });
  test('new node has unique id', async () => {
    const ids = await page.evaluate(() => nodes.map(n => n.id));
    if (new Set(ids).size !== ids.length) throw new Error('duplicate ids: ' + ids.join(','));
  });

  // === Fold/Unfold ===
  test('fold hides children', async () => {
    const fold = await page.$('.node .fold');
    if (!fold) return;
    await fold.click();
    await page.waitForTimeout(200);
    const hidden = await page.$$eval('.node', ns => ns.filter(n => n.style.display === 'none').length);
    if (hidden < 1) throw new Error('fold did not hide');
  });
  test('unfold shows children', async () => {
    const fold = await page.$('.node .fold');
    if (!fold) return;
    await fold.click();
    await page.waitForTimeout(200);
    const visible = await page.$$eval('.node', ns => ns.filter(n => n.style.display !== 'none').length);
    if (visible < 2) throw new Error('unfold did not show');
  });
  test('fold button changes icon', async () => {
    const fold = await page.$('.node .fold');
    if (!fold) return;
    const before = await fold.textContent();
    await fold.click();
    await page.waitForTimeout(100);
    const after = await fold.textContent();
    if (before === after) throw new Error('icon unchanged');
  });

  test('the Expenses total fold button follows the evaluated pill after a JMM round trip', async () => {
    const preview = await browser.newPage({ viewport: { width: 430, height: 860 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const getPlacement = () => preview.evaluate(() => {
        const total = nodes.find(node => node.name === 'total');
        const pill = total.el.getBoundingClientRect();
        const fold = total.el.querySelector(':scope > .fold').getBoundingClientRect();
        return { gap: fold.left - pill.right, width: pill.width };
      });
      const assertAttached = async () => {
        const { gap } = await getPlacement();
        assert.ok(Math.abs(gap - 4) < 0.5, `Expected a 4px fold-button gap, got ${gap}px`);
      };
      await assertAttached();

      const download = await downloadMapArchive(preview);
      const picker = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').tap();
      await preview.getByRole('button', { name: 'Import JMM' }).tap();
      await (await picker).setFiles({ name: download.suggestedFilename(), mimeType: 'application/vnd.mindmap.jmm',
        buffer: await readFile(await download.path()) });
      await preview.waitForFunction(() => nodes[0] !== root && nodes.find(node => node.name === 'total')?._formulaValue != null);
      await assertAttached();

      await preview.evaluate(() => panToNodeInstant(nodes.find(node => node.name === 'total')));
      const fold = preview.locator('.node:has(> .titlebar > .formula-value[data-formula="=SUM($root.$expenses:1)"]) > .fold');
      await fold.tap();
      assert.equal(await preview.evaluate(() => nodes.find(node => node.name === 'total').children[0].el.isConnected), false);
      await fold.tap();
      assert.equal(await preview.evaluate(() => nodes.find(node => node.name === 'total').children[0].el.isConnected), true);

      const { width } = await getPlacement();
      await preview.evaluate(() => {
        nodes.find(node => node.name === 'expenses').children[0].titleHtml = '12345678901234';
        evaluateFormulas();
      });
      await preview.waitForFunction(width => nodes.find(node => node.name === 'total').el.getBoundingClientRect().width > width + 30, width);
      await assertAttached();
    } finally {
      await preview.close();
    }
  });

  // === Roll/Unroll ===
  test('unroll shows body', async () => {
    await page.click('.node');
    await page.waitForTimeout(100);
    const roll = await page.$('.node .rollup');
    if (roll) await roll.click();
    await page.waitForTimeout(200);
    if (!await page.$('.node .body.open')) throw new Error('body not open');
  });
  test('roll hides body', async () => {
    const roll = await page.$('.node .rollup');
    if (!roll) return;
    await roll.click();
    await page.locator('.node .body.open').waitFor({ state: 'detached' });
  });
  test('roll button visible on selected', async () => {
    await page.click('.node');
    await page.waitForTimeout(100);
    const roll = await page.$('.node.selected .rollup');
    if (!roll) throw new Error('roll button missing');
  });

  test('an underline pill thickens for a rolled body and survives JMM reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7762, titleHtml: 'Note with body', bodyHtml: '<p>Note text</p>' },
          { id: 7763, parentId: 7762, titleHtml: 'Title only', pillShape: 'underline' }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        showNodeSettings(nodes[0]);
      });
      await preview.getByRole('combobox', { name: 'Pill shape' }).selectOption('underline');
      await preview.getByRole('button', { name: 'Apply', exact: true }).click();
      const title = preview.locator('.shape-underline > .titlebar').filter({ hasText: 'Note with body' });
      const widths = () => title.evaluate(element => {
        const style = getComputedStyle(element);
        return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth];
      });
      assert.deepEqual(await widths(), ['0px', '0px', '8px', '0px']);
      const titleOnly = preview.locator('.shape-underline > .titlebar').filter({ hasText: 'Title only' });
      assert.equal(await titleOnly.evaluate(element => getComputedStyle(element).borderBottomWidth), '2px');

      await preview.evaluate(() => nodes[0].setRolled(false, { animate: false }));
      assert.deepEqual(await widths(), ['0px', '0px', '3px', '0px']);
      await preview.evaluate(() => {
        nodes[0].setRolled(true, { animate: false });
        select(null);
      });
      await preview.waitForFunction(() => nodes[0].el.classList.contains('rolled'));
      assert.deepEqual(await widths(), ['0px', '0px', '8px', '0px']);
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.deepEqual(saved.nodes.map(node => node.pillShape), ['underline', 'underline']);
      await preview.evaluate(map => loadJsonData(map), saved);
      assert.deepEqual(await widths(), ['0px', '0px', '8px', '0px']);
    } finally {
      await preview.close();
    }
  });

  test('rolling a note restores its bottom lip before any reflow', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Rolled notes', nodes: [
          { id: 7760, titleHtml: 'Canvas host', bodyType: 'canvas', bodyW: 420, bodyH: 260, rolledUp: false },
          { id: 7761, parentId: 7760, titleHtml: 'Nested note', bodyHtml: '<p>Text</p>',
            inBody: true, isNestedMapRoot: true, x: 60, y: 60, bodyW: 180, bodyH: 100 }
        ] });
        select(nodes[1]);
        panToNodeInstant(nodes[0]);
      });
      const title = preview.locator('.body-canvas > .node > .titlebar');
      const lip = () => title.evaluate(element => getComputedStyle(element).borderBottomWidth);
      const roll = title.locator('.rollup');
      assert.equal(await lip(), '8px');
      await roll.click();
      assert.equal(await lip(), '3px');
      await preview.waitForFunction(() => !nodes[1].el.querySelector('.body').getAnimations().length);
      await roll.click();
      await preview.waitForFunction(() => nodes[1].el.classList.contains('rolled'));
      assert.equal(await lip(), '8px');
    } finally {
      await preview.close();
    }
  });

  test('Today Description keeps its purple lip through selection, rolling and deselection', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const description = (await preview.evaluateHandle(() => {
        const node = nodes.find(n => n.text === 'Today').children.find(n => n.text === 'Description');
        panToNodeInstant(node);
        return node.el.querySelector(':scope > .titlebar');
      })).asElement();
      const frame = () => description.evaluate(title => {
        const style = getComputedStyle(title);
        return [style.borderTopColor, style.borderBottomColor, style.borderBottomWidth];
      });
      const purple = 'rgb(171, 71, 188)';
      const selectedFrame = ['rgb(255, 255, 255)', purple, '8px'];
      const unselectedFrame = [purple, purple, '8px'];
      assert.deepEqual(await frame(), unselectedFrame);
      await description.click();
      assert.deepEqual(await frame(), selectedFrame);
      const roll = await description.$('.rollup');
      await roll.click();
      await preview.waitForFunction(() => {
        const body = selected?.el.querySelector(':scope > .body.open');
        return body && !body.getAnimations().length;
      });
      await roll.click();
      await preview.waitForFunction(() => selected?.el.classList.contains('rolled') && !selected.el.getAnimations().length);
      assert.deepEqual(await frame(), selectedFrame);
      await preview.locator('#content > .node > .titlebar > .title').getByText('Today', { exact: true }).click();
      assert.equal(await preview.evaluate(() => selected?.text), 'Today');
      assert.deepEqual(await frame(), unselectedFrame);
    } finally {
      await preview.close();
    }
  });

  // === Formulas ===
  test('formula SUM evaluates', async () => {
    const r = await page.evaluate(() => {
      const f = createNode('=SUM($base, 5)', 400, 200, nodes[0]);
      createNode('10', 600, 200, f).name = 'base';
      evaluateFormulas();
      return f.el.querySelector('.title').textContent;
    });
    if (r !== '15') throw new Error('expected 15, got ' + r);
  });
  test('formula scope resolves local, qualified, and explicit canvas variables', async () => {
    const preview = await browser.newPage({ viewport: { width: 1250, height: 900 } });
    try {
      await preview.goto(MAP_URL);
      const results = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 4, name: 'Scope', nodes: [
          { id: 9600, titleHtml: 'First map', name: 'root', bodyHtml: '<p>Scopes</p>', rolledUp: false, bodyW: 400, bodyH: 170 },
          { id: 9601, parentId: 9600, titleHtml: '=MUL($value, 2)', name: 'left' },
          { id: 9602, parentId: 9601, titleHtml: '3', name: 'value' },
          { id: 9603, parentId: 9600, titleHtml: 'Right', name: 'right', folded: true },
          { id: 9604, parentId: 9603, titleHtml: 'Nested', name: 'nested' },
          { id: 9605, parentId: 9604, titleHtml: '7', name: 'value' },
          { id: 9606, parentId: 9600, titleHtml: '=SUM($root.$left.$value,$root.$right..$value)' },
          { id: 9610, titleHtml: 'Second map', name: '@remote' },
          { id: 9611, parentId: 9610, titleHtml: '12', name: '@shared' },
          { id: 9612, parentId: 9610, titleHtml: '99', name: 'value' }
        ] });
        const [root, branch] = nodes;
        const read = (expr, owner = root) => evalFormula(expr, namedFormulaNodes(nodes), owner);
        let explanation;
        const conflict = evalFormula('$value', namedFormulaNodes(nodes), root, message => { explanation = message; });
        const qualified = nodes.find(node => node.id === 9606)._formulaValue;
        const copy = copyDroppedBranch(branch);
        attachDroppedNode(copy, { parent: root, side: 'right', x: 300, y: 240, insertAt: root.children.length });
        copy.children[0].titleHtml = '9';
        layoutAffectedBranches([copy]);
        const global = read('$@shared', branch);
        const qualifiedGlobal = read('$@remote.$@shared', branch);
        nodes.find(node => node.id === 9612).name = '@shared';
        const globalConflict = read('$@shared', branch);
        nodes.find(node => node.id === 9612).name = 'value';
        return {
          local: read('$value', branch), privateCopy: [branch._formulaValue, copy._formulaValue],
          noSibling: read('$right', branch), explicitRoot: read('$root..$nested.$value', branch),
          direct: read('$right.$value'), recursive: read('$right..$value'), qualified,
          conflict, explanation, global, qualifiedGlobal, globalConflict,
          noImplicitGlobal: read('$shared', branch)
        };
      });
      assert.deepEqual({ ...results, explanation: undefined }, {
        local: 3, privateCopy: ['6', '18'], noSibling: '#REF!', explicitRoot: 7,
        direct: '#REF!', recursive: 7, qualified: '10', conflict: '#AMBIG!', explanation: undefined,
        global: 12, qualifiedGlobal: 12, globalConflict: '#AMBIG!', noImplicitGlobal: '#REF!'
      });
      assert.match(results.explanation, /Rename a variable or qualify it/);
      await preview.evaluate(() => {
        const root = nodes[0];
        selectAndPan(root);
        openTiptapEditor(root, 'body');
      });
      await preview.keyboard.press('End');
      await preview.keyboard.type(' =$right.');
      const popup = preview.locator('.formula-autocomplete');
      await popup.getByRole('option', { name: '$nested', exact: true }).waitFor();
      assert.equal(await popup.getByRole('option', { name: '$value', exact: true }).count(), 0);
      await preview.keyboard.type('.');
      await popup.getByRole('option', { name: '$value', exact: true }).click();
      assert.equal(await preview.locator('.ProseMirror .formula-editing').textContent(), '=$right..$value');
      await preview.locator('#tbDone').click();
      await preview.evaluate(() => showNodeSettings(nodes[0]));
      await preview.getByRole('tab', { name: 'Data', exact: true }).click();
      const input = preview.getByRole('textbox', { name: 'Variable name' });
      await input.fill('@canvas');
      assert.equal(await input.evaluate(field => field.validity.valid), false);
      await input.fill('root');
      assert.match(await preview.locator('#nsVariableHelp').textContent(), /canvas-wide variable/);
    } finally {
      await preview.close();
    }
  });
  test('the demo 3D branch preserves the imported example and resolves its variables', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const result = await preview.evaluate(() => {
        const demo = nodes[0];
        const branch = demo.children.find(node => node.text === '3D');
        const model = branch?.children.find(node => node.bodyType === 'model3d');
        const height = nodes.find(node => node.name === 'tile_h');
        const data = model.children.find(node => node.name === 'tile_data');
        const record = model.canvasModels[0];
        const evaluate = expr => evalFormula(expr, namedFormulaNodes(nodes), model);
        return { root: demo.name, title: model.text, tools: record.model.solids.map(item => item.kind),
          tile: height._formulaValue, wireframe: record.wireframe, hiddenLines: record.hideHiddenLines,
          inputs: data.children.map(node => noteText(node.titleHtml)),
          variables: ['tile_w', 'tile_c', 'tile_h', 'NW', 'NC', 'NH'].map(name => evaluate('$' + name)) };
      });
      assert.deepEqual(result, { root: 'root', title: '3D Model', tools: ['extrusion', 'linear'],
        tile: '3', wireframe: true, hiddenLines: true, inputs: ['H', 'W', 'C', '#H', '#W', '#C', 'Tile dimensions'],
        variables: [4, 4, 3, 2, 2, 2] });
      await preview.evaluate(() => {
        const branch = nodes[0].children.find(node => node.text === '3D');
        branch.el.querySelector(':scope > .fold').click();
        const model = branch.children.find(node => node.bodyType === 'model3d');
        model.setRolled(false, { animate: false });
        selectAndPan(model);
      });
      const modelImage = preview.locator('.node.selected .model-node-view img');
      await modelImage.waitFor();
      const source = await modelImage.getAttribute('src');
      const copiedValues = await preview.evaluate(() => {
        const root = nodes[0];
        const branch = root.children.find(node => node.text === '3D');
        const original = branch.children.find(node => node.bodyType === 'model3d');
        const copy = copyDroppedBranch(branch);
        attachDroppedNode(copy, { parent: root, side: 'right', x: 900, y: 600, insertAt: root.children.length });
        const copiedModel = copy.children.find(node => node.bodyType === 'model3d');
        collectSubtree(copy).find(node => node.name === 'W').titleHtml = '10';
        layoutHierarchical(root);
        const named = namedFormulaNodes(nodes);
        return [evalFormula('$tile_w', named, original), evalFormula('$tile_w', named, copiedModel)];
      });
      assert.deepEqual(copiedValues, [4, 5]);
      assert.equal(await modelImage.getAttribute('src'), source);
      await preview.evaluate(() => {
        const original = nodes[0].children.find(node => node.text === '3D');
        collectSubtree(original).find(node => node.name === 'W').titleHtml = '10';
        layoutHierarchical(nodes[0]);
      });
      await preview.waitForFunction(src => document.querySelector('.node.selected .model-node-view img')?.src !== src, source);
    } finally {
      await preview.close();
    }
  });
  test('formula pills update after editing a referenced title and through undo and redo', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8500, titleHtml: 'Formula map', name: 'root' },
          { id: 8501, parentId: 8500, titleHtml: '10', name: 'amount' },
          { id: 8502, parentId: 8500, titleHtml: 'Subtotal', name: 'subtotal' },
          { id: 8503, parentId: 8500, titleHtml: '=MUL($root.$subtotal,2)' }
        ] });
      });
      const edit = async (id, value) => {
        await preview.evaluate(id => {
          const node = nodes.find(item => item.id === id);
          select(node);
          panToNodeInstant(node);
          openTiptapEditor(node, 'title');
          tiptapEditor.commands.focus();
        }, id);
        await preview.keyboard.press('Control+a');
        await preview.keyboard.type(value);
        await preview.getByRole('button', { name: 'Done', exact: true }).click();
      };
      const pills = () => preview.evaluate(() => [8502, 8503].map(id =>
        nodes.find(node => node.id === id).el.querySelector(':scope > .titlebar > .title').textContent.trim()));
      await edit(8502, '=SUM($root.$amount,5) ');
      assert.match(await preview.evaluate(() => nodes.find(node => node.id === 8502).titleHtml), /data-formula="=SUM\(\$root\.\$amount,5\)"/);
      assert.equal((await pills())[0], '15');
      await edit(8501, '1000');
      assert.deepEqual(await pills(), ['1005', '2010']);
      await preview.evaluate(() => doUndo());
      assert.deepEqual(await pills(), ['15', '30']);
      await preview.evaluate(() => doRedo());
      assert.deepEqual(await pills(), ['1005', '2010']);
      await edit(8502, '7');
      assert.deepEqual(await pills(), ['7', '14']);
      await preview.evaluate(() => doUndo());
      assert.deepEqual(await pills(), ['1005', '2010']);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await pills(), ['1005', '2010']);
      await edit(8501, '0xF');
      assert.deepEqual(await pills(), ['0x14', '0x28']);
    } finally {
      await preview.close();
    }
  });
  test('formula pills detect circular references and recover when a source changes', async () => {
    const results = await page.evaluate(() => {
      const named = {
        total: { titleHtml: '=SUM($adjusted,5)' },
        adjusted: { titleHtml: '=$total' },
        fallback: { titleHtml: '=IF(0,$fallback,7)' }
      };
      const values = [evalFormula('$total', named), evalFormula('$adjusted', named), evalFormula('$fallback', named)];
      named.adjusted.titleHtml = '<span class="formula-value" data-formula="=SUM(0x5,0b101)">=cached</span>';
      values.push(evalFormula('$total', named));
      return values;
    });
    assert.deepEqual(results, ['#CYCLE!', '#CYCLE!', 7, '0xF']);
  });
  test('formula IF evaluates', async () => {
    const r = await page.evaluate(() => evalFormula('IF(1>0, "yes", "no")', {}));
    if (r !== 'yes') throw new Error('expected yes, got ' + r);
  });
  test('formula LET returns its value and defines a scoped variable across a JMM round trip', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 1100, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const initial = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 9, nodes: [
          { id: 9700, name: 'root', titleHtml: '=SUM($root.$left.$width,$root.$right.$width,$@shared,$tableWidth)' },
          { id: 9701, parentId: 9700, name: 'left', titleHtml: '=LET($width, MUL($raw, 2))' },
          { id: 9702, parentId: 9701, name: 'raw', titleHtml: '4' },
          { id: 9703, parentId: 9700, name: 'right', titleHtml: '=LET($width, 5)' },
          { id: 9704, parentId: 9700, titleHtml: '=IF(false, LET($unused, 3), 0)' },
          { id: 9705, titleHtml: '=LET($@shared, 0xA)' },
          { id: 9706, parentId: 9700, titleHtml: 'Table',
            bodyHtml: '<table><tr><td data-formula="=LET($tableWidth, ADD(2, 3))">5</td></tr></table>' }
        ] });
        const [root, left] = nodes;
        const scope = namedFormulaNodes(nodes);
        const read = (expr, owner = root) => evalFormula(expr, scope, owner);
        const standalone = createFormulaEvaluator({});
        return {
          pill: root._formulaValue, width: left._formulaValue, own: read('$width', left),
          qualified: read('$root.$left.$width'), ambiguous: read('$width'),
          inactive: read('$unused'), cycle: read('LET($self, $self + 1)'),
          invalid: read('LET($left.$width, 7)'), base: read('$@shared'),
          options: formulaCompletionNames(scope, root, '$left.'),
          nested: standalone.expression('SUM(LET($x, 2), LET($x, $x + 1), $x)'),
          assigned: standalone.expression('$x')
        };
      });
      assert.deepEqual(initial, { pill: '0x1C', width: '8', own: 8, qualified: 8, ambiguous: '#AMBIG!',
        inactive: '#REF!', cycle: '#CYCLE!', invalid: '#ERR', base: '0xA',
        options: ['raw', 'width'], nested: 8, assigned: 3 });
      await preview.evaluate(() => {
        nodes[2].titleHtml = '9';
        renderMapLayout(true, true);
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
      });
      const saved = await preview.evaluate(() => {
        const [root, left] = nodes;
        const right = nodes.find(node => node.name === 'right');
        const read = (expr, owner) => evalFormula(expr, namedFormulaNodes(nodes), owner);
        return [root._formulaValue, read('$width', left), read('$width', right), read('$tableWidth', root)];
      });
      assert.deepEqual(saved, ['0x26', 18, 5, 5]);
    } finally {
      await preview.close();
    }
  });

  test('formula LET resolves forward references and qualified names, and rejects cycles', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 1100, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const cases = [
        ['SUM(LET($my,5),$my)', 10],
        ['SUM(LET($my = 5), $my)', 10],
        ['SUM($my,LET($my,5))', 10],
        ['SUM($a, LET($a, $b + 1), LET($b, 2))', 8],
        ['SUM($x, IF(false, LET($x, 1), LET($x, 5)))', 10],
        ['IF(false, LET($unused, 5), $unused)', '#REF!'],
        ['SUM($unused, false && LET($unused, 5))', '#REF!'],
        ['LET($self, $self + 1)', '#CYCLE!'],
        ['SUM($left, LET($left, $right), LET($right, $left))', '#CYCLE!'],
        ['IF($choice, LET($choice, 5), 0)', '#CYCLE!'],
        ['IF(false, LET($self, $self), 0)', 0]
      ];
      const values = await preview.evaluate(expressions => expressions.map(expr => evalFormula(expr, {})),
        cases.map(([expr]) => expr));
      assert.deepEqual(values, cases.map(([, value]) => value));

      const scoped = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 9, name: 'LET scopes', nodes: [
          { id: 9710, titleHtml: 'LET scopes', name: 'main', bodyHtml: '<p>Example</p>', rolledUp: false, bodyW: 400, bodyH: 185 },
          { id: 9711, parentId: 9710, name: 'var', titleHtml: '= SUM($var.$var,LET($var,5))' },
          { id: 9712, parentId: 9710, name: 'draw', titleHtml: 'Draw' },
          { id: 9713, parentId: 9712, titleHtml: 'Inside draw' },
          { id: 9714, parentId: 9713, titleHtml: '=LET($var, 7)' }
        ] });
        const [root, formula] = nodes;
        const named = namedFormulaNodes(nodes);
        const read = expr => evalFormula(expr, named, root);
        return {
          pill: formula._formulaValue,
          direct: read('$var.$var'), descendant: read('$draw..$var'),
          tooShallow: read('$draw.$var'), ambiguous: read('$var'),
          directCompletion: formulaCompletionNames(named, root, '$var.'),
          descendantCompletion: formulaCompletionNames(named, root, '$draw..'),
          quotedCompletion: formulaCompletionNames(named, root, '', '=CONCAT("LET($fake,9)", $fa').includes('fake'),
          forwardCompletion: formulaCompletionNames(named, root, '', '=SUM($m').includes('my')
        };
      });
      assert.deepEqual(scoped, { pill: '10', direct: 5, descendant: 7, tooShallow: '#REF!', ambiguous: '#AMBIG!',
        directCompletion: ['var'], descendantCompletion: ['var'], quotedCompletion: false, forwardCompletion: false });

      await preview.evaluate(() => {
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.keyboard.press('End');
      await preview.keyboard.type(' =SUM(LET($my,5),$m');
      const suggestion = preview.getByRole('option', { name: '$my', exact: true });
      await suggestion.click();
      await preview.keyboard.type(') ');
      const result = preview.locator('.ProseMirror .formula-value');
      assert.equal(await result.textContent(), '10');
      assert.equal(await result.getAttribute('data-formula'), '=SUM(LET($my,5),$my)');
      await preview.locator('#tbDone').click();
    } finally {
      await preview.close();
    }
  });

  test('formula error highlights committed tokens and explains them on hover', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 1100, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const problems = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 10, nodes: [
          { id: 2010, name: 'root', titleHtml: 'Formulas', bodyHtml: '<p>Example</p>', rolledUp: false, bodyW: 450, bodyH: 200 },
          { id: 2011, parentId: 2010, name: 'number', titleHtml: '5' }
        ] });
        const owner = nodes[0];
        const expressions = ['SUM($root.$missing,', 'SOM(5,', 'SUM(1;2)', 'DIV(5,0)', 'FORMAT("{:.2q}",5)', 'IF(false,$missing,5)'];
        return expressions.map(expr => {
          const error = createFormulaEvaluator(namedFormulaNodes(nodes)).diagnose(expr, owner);
          return error ? [error.code, expr.slice(error.range.start, error.range.end)] : null;
        });
      });
      assert.deepEqual(problems, [['#REF!', '$missing'], ['#ERR', 'SOM'], ['#ERR', ';'], ['#NUM', '0'], ['#ERR', '"{:.2q}"'], null]);
      await preview.evaluate(() => {
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.keyboard.press('End');
      await preview.keyboard.type(' =SUM($miss');
      const highlighted = () => preview.evaluate(() =>
        [...(CSS.highlights.get('mindnote-formula-error') || [])].map(range => range.toString()));
      assert.deepEqual(await highlighted(), []);
      await preview.keyboard.type(', 1');
      assert.deepEqual(await highlighted(), ['$miss']);
      const token = await preview.evaluate(() => {
        const [range] = CSS.highlights.get('mindnote-formula-error');
        const rect = range.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      await preview.mouse.move(token.x, token.y);
      const tooltip = preview.locator('.formula-error-tip');
      await tooltip.waitFor({ state: 'visible' });
      assert.match(await tooltip.textContent(), /Check the spelling/);
      await preview.evaluate(() => {
        const [range] = CSS.highlights.get('mindnote-formula-error');
        const selected = window.getSelection();
        selected.removeAllRanges();
        selected.addRange(range.cloneRange());
      });
      await preview.keyboard.type('$number');
      assert.deepEqual(await highlighted(), []);
      await preview.keyboard.press('End');
      await preview.keyboard.type(') ');
      assert.equal(await preview.locator('.ProseMirror .formula-value').textContent(), '6');
      await preview.locator('#tbDone').click();
    } finally {
      await preview.close();
    }
  });

  test('named table parameters drive 3D slicing and keep cell shortcuts and names through JMM', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 900, height: 880 }, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 10, name: 'Table parameters', nodes: [
          { id: 2020, titleHtml: 'Project', name: 'project' },
          { id: 2021, parentId: 2020, titleHtml: 'Parameters', bodyW: 475, bodyH: 260, rolledUp: false,
            bodyHtml: '<table><thead><tr><th>Name</th><th>Value</th><th>Position</th></tr></thead><tbody>' +
              '<tr><td>H</td><td>12</td><td data-formula="=$_row*10+$_column">23</td></tr>' +
              '<tr><td>Number H</td><td>3</td><td></td></tr><tr><td>Gap</td><td>2</td><td></td></tr></tbody></table>' },
          { id: 2022, parentId: 2020, titleHtml: 'Tiles', bodyType: 'model3d', bodyW: 300, bodyH: 240, rolledUp: false,
            canvasModels: [{ id: 1, model: { solids: [{ id: 1, name: 'Tensor', kind: 'box', position: [0,0,0],
              rotation: [0,0,0], scale: [1,1,1], size: [12,8,6] }] } }] },
          { id: 2023, parentId: 2020, name: 'tile_2', titleHtml: '4' }
        ] });
        selectAndPan(nodes[1]);
        openTiptapEditor(nodes[1], 'body');
      });
      const selectCell = (row, column) => page.evaluate(([row, column]) => {
        focusTableContent(tiptapEditor, tiptapEditor.view.dom.querySelector('table').rows[row].cells[column]);
      }, [row, column]);
      const properties = async (name, row, column) => {
        await selectCell(row, column);
        await page.getByRole('button', { name: 'Table cell actions' }).click();
        await page.getByRole('menuitem', { name, exact: true }).click();
        return page.getByRole('dialog', { name, exact: true });
      };
      let dialog = await properties('Table properties', 1, 0);
      const name = dialog.getByRole('textbox', { name: 'Variable name' });
      for (const invalid of ['_params', '$params']) {
        await name.fill(invalid);
        assert.equal(await name.evaluate(field => field.validity.valid), false);
      }
      await name.fill('params');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      dialog = await properties('Row properties', 1, 0);
      await dialog.getByRole('textbox', { name: 'Variable name' }).fill('height');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      dialog = await properties('Column properties', 1, 1);
      await dialog.getByRole('textbox', { name: 'Variable name' }).fill('amount');
      await dialog.getByRole('button', { name: 'Background color' }).click();
      await page.getByRole('dialog', { name: 'Choose color' }).locator('[data-color="#e3f2fd"]').click();
      await dialog.getByRole('button', { name: 'Apply' }).click();

      await selectCell(1, 0);
      await page.keyboard.press('Shift+ArrowDown');
      const focused = () => page.evaluate(() => {
        const cell = editorTableCell();
        return [cell.parentElement.rowIndex, cell.cellIndex];
      });
      assert.deepEqual(await focused(), [2, 0]);
      assert.equal(await page.locator('.ProseMirror table tr').nth(2).getAttribute('data-table-row'), 'height');
      assert.equal(await page.locator('.ProseMirror table tr').nth(2).locator('td').nth(2).textContent(), '33');
      await page.keyboard.press('End');
      await page.keyboard.press('ArrowRight');
      assert.deepEqual(await focused(), [2, 1]);
      await page.keyboard.press('ArrowDown');
      assert.deepEqual(await focused(), [3, 1]);
      await selectCell(3, 2);
      await page.keyboard.press('Tab');
      assert.deepEqual(await focused(), [4, 0]);
      assert.equal(await page.locator('.ProseMirror table tr').count(), 5);
      await page.locator('#tbDone').click();

      const read = () => page.evaluate(() => {
        const owner = nodes.find(node => node.id === 2022);
        const expressions = [
          '$project..$params.GETVALUE($height,$amount)',
          '$project..$params.GETROW("height")',
          '$project..$params.GETCOLUMN($amount)',
          'REF(CONCAT("project.$tile_",2))',
          '$_row'
        ];
        return expressions.map(expr => evalFormula(expr, namedFormulaNodes(nodes), owner));
      });
      assert.deepEqual(await read(), [12, ['H', 12, 33], ['Value', 3, 12, 2, ''], 4, '#REF!']);
      assert.deepEqual(await page.evaluate(() => inlineFormulaMatches('Height =$project..$params.GETVALUE($height,$amount) mm')
        .map(match => match.formula)), ['=$project..$params.GETVALUE($height,$amount)']);

      await page.evaluate(() => selectAndPan(nodes.find(node => node.id === 2022)));
      const open = () => page.locator('.node.selected .model-node-view').getByRole('button', { name: '3D modeling', exact: true }).click();
      await open();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const sheet = editor.locator('.modeling-sheet');
      const tool = label => editor.getByRole('button', { name: label, exact: true });
      await tool('Slicer').click();
      await sheet.getByLabel('Slice mode').selectOption('interval');
      const interval = '=DIV($project..$params.GETVALUE($height,$amount),$project..$params.GETVALUE($Number_H,$amount))';
      const gap = '=$project..$params.GETVALUE($Gap,$amount)';
      await sheet.getByLabel('X interval', { exact: true }).fill('=$project..$params.GETVALUE($height,$am');
      await editor.getByRole('option', { name: '$amount', exact: true }).waitFor();
      await sheet.getByLabel('X interval', { exact: true }).fill(interval);
      await sheet.getByLabel('X gap', { exact: true }).fill('=DIV(1,0)');
      assert.equal(await editor.locator('.formula-input-mirror .formula-problem-text').textContent(), '0');
      await sheet.getByLabel('X gap', { exact: true }).fill(gap);
      await tool('Slice solid').click();
      await editor.getByText('Solid sliced.', { exact: true }).waitFor();
      await tool('Done').click();
      const slices = () => page.evaluate(() => nodes.find(node => node.id === 2022).canvasModels[0].model.solids.at(-1).slice);
      assert.equal((await slices()).intervals[0], 4);
      assert.equal((await slices()).gaps[0], 2);
      await page.evaluate(() => {
        const params = nodes.find(node => node.id === 2021);
        const template = document.createElement('template');
        template.innerHTML = params.bodyHtml;
        const table = template.content.querySelector('table');
        table.rows[3].cells[1].textContent = '3';
        params.bodyHtml = template.innerHTML;
        renderMapLayout(true, true);
        const saved = JSON.parse(MindMap.prepareJmmSave().content);
        if (saved.schemaVersion !== 11) throw new Error('Expected the named-table JMM schema');
        loadJsonData(saved);
        selectAndPan(nodes.find(node => node.id === 2022));
      });
      assert.deepEqual(await read(), [12, ['H', 12, 33], ['Value', 3, 12, 3, ''], 4, '#REF!']);
      await open();
      await tool('Slicer').click();
      assert.equal(await sheet.getByLabel('X interval', { exact: true }).inputValue(), interval);
      await tool('Apply changes').click();
      assert.equal((await slices()).gaps[0], 3);
    } finally {
      await page.close();
    }
  });

  test('formula list functions compose with nested lists, ranges, and item scope', async () => {
    const cases = [
      ['LIST(1,2,3)', [1, 2, 3]], ['LIST(LIST(1,2),LIST(3))', [[1, 2], [3]]],
      ['LIST(RANGE(1,6,2))', [1, 3, 5]], ['LIST(RANGE(6,0,-2))', [6, 4, 2]],
      ['LIST(RANGE(4,1))', []],
      ['LIST(RANGE(1,4,0))', '#NUM'], ['LIST(RANGE(10001))', '#NUM'],
      ['HEAD(RANGE(6),2)', [0, 1]], ['TAIL(LIST(0,1,2,3),2)', [2, 3]],
      ['TAIL(LIST(0,1,2,3),-1)', [3]], ['REVERSE(LIST(1,2,3))', [3, 2, 1]],
      ['SUBRANGE(RANGE(8),1,7,2)', [1, 3, 5]], ['SUBRANGE(RANGE(4),null,null,-1)', [3, 2, 1, 0]],
      ['FLATTEN(LIST(1,LIST(2,LIST(3)),LIST()))', [1, 2, 3]],
      ['SORT(LIST(12,3,1,3))', [1, 3, 3, 12]], ['SORT(LIST("a","C","b"),true)', ['b', 'a', 'C']],
      ['UNIQUE(LIST(LIST(1),LIST(1),"1",1,1))', [[1], '1', 1]],
      ['COLLECT(RANGE(1,5),SQR($_))', [1, 4, 9, 16]],
      ['COLLECT(RANGE(3))', [0, 1, 2]],
      ['FILTER(RANGE(6),MOD($_,2)==0)', [0, 2, 4]],
      ['COLLECT(LIST(2,3),SUM(FILTER(RANGE($_),$_>0),$_))', [3, 6]],
      ['COLLECT(LIST(2,3),SUM(LET($item,$_+1),$item))', [6, 8]],
      ['SUM(LET($item,10),COLLECT(LIST(2,3),SUM(LET($item,$_+1),$item)),$item)', 34],
      ['SUM(LIST(0x5,0b101))', '0xA'], ['$_', '#REF!'],
      ['LEFT("MindNote",4)', 'Mind'], ['RIGHT("MindNote",4)', 'Note']
    ];
    const actual = await page.evaluate(cases => {
      const named = namedFormulaNodes(nodes);
      return cases.map(([expr]) => evalFormula(expr, named, nodes[0]));
    }, cases);
    for (let i = 0; i < cases.length; i++) assert.deepEqual(actual[i], cases[i][1], cases[i][0]);
    assert.deepEqual(await page.evaluate(() => {
      const value = evalFormula('RANGE(1000000000)', namedFormulaNodes(nodes), nodes[0]);
      return [value.length, formulaDisplayText(value), formulaItemScopeAtCaret('FILTER(LIST(1,2),MOD($_,')];
    }), [1000000000, 'RANGE(0, 1000000000, 1)', true]);
  });

  test('relative table references shift cells and bands and preserve fixed targets through JMM', async () => {
    const preview = await browser.newPage({ offline: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 11, name: 'Table offsets', nodes: [
          { id: 2020, titleHtml: 'Project', name: 'project' },
          { id: 2021, parentId: 2020, titleHtml: 'Parameters', bodyW: 475, bodyH: 260, rolledUp: false,
            bodyHtml: '<table data-table-variable="params"><thead><tr><th>key</th><th>from</th><th>gap</th><th>value</th></tr></thead><tbody>' +
              '<tr data-table-row="first"><td>first</td><td data-formula="=RIGHT($_,2)"></td><td>0</td><td>12</td></tr>' +
              '<tr data-table-row="next"><td>next</td><td data-formula="=$params.RIGHT($_,2)"></td><td>1</td><td>24</td></tr>' +
              '<tr data-table-row="last"><td>last</td><td data-formula="=RIGHT(UP($_),2)"></td><td data-formula="=SUM(HEAD($params.UP($params.ROW($last)),2))"></td><td data-formula="=DOWN(UP($_))"></td></tr>' +
              '</tbody></table>' }
        ] });
      });
      const external = () => preview.evaluate(() => [
        '$params.RIGHT($first,$from,2)', 'SUM(HEAD($params.UP($params.ROW($next)),2))',
        'HEAD($params.LEFT($params.COLUMN($value)),3)', 'REVERSE($params.GETROW($first))',
        '$params.GETVALUE($last,$value)', '$params.RIGHT($first,$value)'
      ].map(expr => evalFormula(expr, namedFormulaNodes(nodes), nodes[0])));
      assert.deepEqual(await external(), [12, 12, ['gap', 0, 1], [12, 0, 12, 'first'], '#CYCLE!', '#REF!']);
      await preview.evaluate(() => {
        selectAndPan(nodes[1]);
        openTiptapEditor(nodes[1], 'body');
      });
      const cell = (row, column) => preview.locator('.ProseMirror tr').nth(row).locator('td, th').nth(column);
      const state = async (row, column) => [await cell(row,column).getAttribute('data-formula'), await cell(row,column).textContent()];
      const change = (action, row, column) => preview.evaluate(([action, row, column]) => {
        const table = tiptapEditor.view.dom.querySelector('table');
        changeTableStructure(action, table.rows[row].cells[column]);
      }, [action, row, column]);
      assert.deepEqual(await state(1, 1), ['=RIGHT($_,2)', '12']);
      assert.deepEqual(await state(2, 1), ['=$params.RIGHT($_,2)', '24']);
      assert.deepEqual(await state(3, 1), ['=RIGHT(UP($_),2)', '24']);
      assert.deepEqual(await state(3, 2), ['=SUM(HEAD($params.UP($params.ROW($last)),2))', '24']);
      await change('insertColumnBefore', 1, 2);
      assert.deepEqual(await state(1, 1), ['=RIGHT($_, 3)', '12']);
      assert.deepEqual(await state(2, 1), ['=$params.RIGHT($_, 3)', '24']);
      await change('insertRowBefore', 3, 1);
      assert.deepEqual(await state(4, 1), ['=RIGHT(UP($_, 2), 3)', '24']);
      assert.deepEqual(await state(4, 3), ['=SUM(HEAD($params.UP($params.ROW($last), 2),2))', '24']);
      await change('deleteColumn', 1, 2);
      assert.deepEqual(await state(1, 1), ['=RIGHT($_, 2)', '12']);
      await change('deleteColumn', 1, 3);
      assert.deepEqual(await state(1, 1), ['=#REF!', '#REF!']);
      await preview.evaluate(() => {
        closeTiptapEditor();
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        selectAndPan(nodes[1]);
        openTiptapEditor(nodes[1], 'body');
      });
      assert.deepEqual(await state(1, 1), ['=#REF!', '#REF!']);
    } finally {
      await preview.close();
    }
  });

  test('Boolean and arithmetic operators follow precedence and short-circuit conditions', async () => {
    const cases = [
      ['GT(3,2)', true], ['GE(2,2)', true], ['LT(3,2)', false], ['LE(2,2)', true],
      ['EQ(5,0x5)', true], ['NE(5,0x5)', false], ['NOT(FALSE)', true],
      ['AND(3>2,NOT(2>3))', true], ['OR(false,LE(1,2))', true],
      ['XOR(true,true,false)', false], ['XOR(true,true,true)', true],
      ['1<2 ^ 3>=4 & !false | false', true], ['true ^ true & false', true],
      ['false & $unknown', false], ['true | $unknown', true],
      ['AND(false,$unknown)', false], ['OR(true,$unknown)', true],
      ['IF(2<3 & 4>=4,7,$unknown)', 7],
      ['SUM(LET($chosen,5),IF(true | $unknown,$chosen,0))', 10],
      ['IF(LET($a,0)&LET($a,1),2,$a)', 0],
      ['FILTER(RANGE(1,8),$_>2 & $_<6 ^ $_==7)', [3, 4, 5, 7]],
      ['3+4*2-4/2', 9], ['(3+4)*2', 14], ['2**3**2', 512],
      ['17//5', 3], ['-17//5', -3], ['17//-5', -3], ['-17%5', -2],
      ['0xA//0b10', '0x5'], ['5//0', '#NUM'],
      ['|-3 + 1|', 2], ['|2-|-3||', 1], ['|-5| | false', true],
      ['ABS(NEG(0x5))', '0x5'], ['NEG(ABS(-5))', -5], ['GT(3)', '#ERR']
    ];
    const results = await page.evaluate(cases => cases.map(([expr]) => evalFormula(expr, namedFormulaNodes(nodes), nodes[0])), cases);
    cases.forEach(([expr, value], i) => assert.deepEqual(results[i], value, expr));
    assert.deepEqual(await page.evaluate(() => inlineFormulaMatches('Limit =|-7| and flag =2>1 & true.')
      .map(match => match.formula)), ['=|-7|', '=2>1 & true']);
    const archived = await page.evaluate(() => {
      const prior = JSON.parse(MindMap.prepareJmmSave().content);
      try {
        loadJsonData({ appVersion: '1.0.114', schemaVersion: 12, nodes: [
          { id: 12345, titleHtml: '=2+3^2', bodyHtml: '<p>=CONCAT("x^y", 2^3)</p><table><tr><td data-formula="=3^2">9</td></tr></table>' }
        ] });
        const imported = [pillFormulaSource(nodes[0]), nodes[0].bodyHtml];
        nodes[0].titleHtml = '=true ^ false';
        const saved = JSON.parse(MindMap.prepareJmmSave().content);
        loadJsonData(saved);
        return { imported, schema: saved.schemaVersion,
          value: evalFormula(pillFormulaSource(nodes[0]).slice(1), namedFormulaNodes(nodes), nodes[0]) };
      } finally {
        loadJsonData(prior);
      }
    });
    assert.equal(archived.imported[0], '=2+3**2');
    assert.match(archived.imported[1], /"x\^y", 2\*\*3/);
    assert.match(archived.imported[1], /data-formula="=3\*\*2"/);
    assert.equal(archived.schema, 13);
    assert.equal(archived.value, true);
  });

  test('Demo reports filter named columns and JOIN rows into live rendered tables', async () => {
    const preview = await browser.newPage({ viewport: { width: 1060, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const filtered = 'FILTER($parts,$parts.GETVALUE($_row,$Cost)>=100,{keepHeader:true})';
      const joined = 'JOIN($parts,$suppliers,"Supplier_ID","ID",{type:"left",order_by:"left.Cost",descending:true,keepHeader:true})';
      const values = await preview.evaluate(([filtered, joined]) => {
        const owner = nodes.find(node => node.name === 'reports');
        const context = namedFormulaNodes(nodes);
        return [
          filtered, joined,
          'FILTER($parts,$parts.GETVALUE($_row,$Cost)>500,{keepHeader:true})',
          'FILTER($parts,IF($_row==1,$unknown_counterpart,$_row==2),{keepHeader:true})',
          'COLLECT($parts,$_row)',
          'JOIN(LIST(LIST("ID","V"),LIST(1,"a"),LIST(1,"b"),LIST(2,"c")),LIST(LIST("ID","W"),LIST(1,10),LIST(1,11),LIST(3,12)),"ID","ID",{leftHeader:true,rightHeader:true,type:"full",order_by:"right.W",keepHeader:true})',
          'JOIN($parts,$suppliers,"Supplier_ID","ID",{order_by:"Missing"})',
          'FILTER($parts, true, {keepHeader: "yes"})'
        ].map(expr => evalFormula(expr, context, owner));
      }, [filtered, joined]);
      assert.deepEqual(values, [
        [['Part', 'Supplier ID', 'Cost'], ['Bracket', 'S2', 125], ['Spacer', 'S3', 180]],
        [['Part', 'Supplier ID', 'Cost', 'ID', 'Name'], ['Spacer', 'S3', 180, '', ''],
          ['Bracket', 'S2', 125, 'S2', 'Beacon'], ['Bolt', 'S1', 40, 'S1', 'Atlas']],
        [['Part', 'Supplier ID', 'Cost']],
        [['Part', 'Supplier ID', 'Cost'], ['Bolt', 'S1', 40]], [1, 2, 3, 4],
        [['ID', 'V', 'ID', 'W'], [1, 'a', 1, 10], [1, 'b', 1, 10], [1, 'a', 1, 11],
          [1, 'b', 1, 11], ['', '', 3, 12], [2, 'c', '', '']],
        '#REF!', '#ERR'
      ]);
      const show = () => preview.evaluate(() => {
        const report = nodes.find(node => node.name === 'reports');
        report.setRolled(false, { animate: false });
        selectAndPan(report);
        renderMapLayout(true, true);
      });
      const output = preview.locator('.node.selected > .body > .body-content .formula-table-result');
      const rows = index => output.nth(index).locator('.formula-table-row').evaluateAll(items =>
        items.map(row => [...row.children].map(cell => cell.textContent)));
      await show();
      const [header, spacer, bracket, bolt] = values[1].map(row => row.map(String));
      const cedar = ['', '', '', 'S4', 'Cedar'];
      const checkJoins = async (matched, left) => {
        assert.equal(await output.count(), 5);
        assert.deepEqual(await Promise.all([1, 2, 3, 4].map(rows)), [
          [header, ...matched], [header, ...left],
          [header, ...matched, cedar], [header, ...left, cedar]
        ]);
      };
      const storedRows = expression => preview.evaluate(expression => {
        const report = nodes.find(node => node.name === 'reports');
        return evalFormula(expression, namedFormulaNodes(nodes), report);
      }, expression);
      assert.deepEqual(await rows(0), values[0].map(row => row.map(String)));
      await checkJoins([bracket, bolt], [spacer, bracket, bolt]);
      const full = [header, spacer, bracket, bolt, cedar];
      assert.deepEqual((await storedRows('$my_data')).map(row => row.map(String)), full);
      assert.deepEqual((await storedRows('TABLE($my_data,{headerRow:true})')).rows.map(row => row.map(String)), full);

      await preview.evaluate(() => {
        const parts = nodes.find(node => node.text === 'Parts');
        parts.bodyHtml = parts.bodyHtml.replace('>40<', '>200<');
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
      });
      await show();
      assert.deepEqual(await rows(0), [['Part', 'Supplier ID', 'Cost'], ['Bolt', 'S1', '200'],
        ['Bracket', 'S2', '125'], ['Spacer', 'S3', '180']]);
      const updatedBolt = ['Bolt', 'S1', '200', 'S1', 'Atlas'];
      await checkJoins([updatedBolt, bracket], [updatedBolt, spacer, bracket]);
      assert.deepEqual((await storedRows('$my_data')).map(row => row.map(String)),
        [header, updatedBolt, spacer, bracket, cedar]);
    } finally {
      await preview.close();
    }
  });

  test('a saved JOIN can be queried by column name from another note', async () => {
    const preview = await browser.newPage();
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const values = await preview.evaluate(() => {
        const owner = nodes.find(node => node.text === 'Query a saved join');
        const saved = '$root.$reports.$my_data';
        const filtered = 'FILTER(' + saved + ',' + saved + '.GETVALUE($_row,$Cost)>=100,{keepHeader:true})';
        const context = namedFormulaNodes(nodes);
        return [
          saved + '.GETVALUE("Bracket","right.Name")',
          saved + '.GETROW($Bolt)',
          saved + '.GETCOLUMN($Cost)',
          filtered,
          'JOIN(' + filtered + ',$root.$reports.$suppliers,"right.ID","ID",{keepHeader:true})',
          'JOIN(FILTER($root.$reports.$parts,$_row>2),$root.$reports.$suppliers,"Supplier_ID","ID")',
          'LET($matched=JOIN($root.$reports.$suppliers,$root.$reports.$suppliers,"ID","ID"))',
          'IF(LET($matched=JOIN($root.$reports.$suppliers,$root.$reports.$suppliers,"ID","ID")), $matched.GETVALUE(2,"right.ID"), false)',
          'IF(LET($matched=JOIN($root.$reports.$suppliers,$root.$reports.$suppliers,"ID","ID")), $matched.GETVALUE(2,"ID"), false)',
          'IF(LET($matched=' + filtered + '), $matched.GETVALUE("Bracket",$Cost), false)'
        ].map(expr => evalFormula(expr, context, owner));
      });
      assert.deepEqual(values, [
        'Beacon', ['Bolt', 'S1', 40, 'S1', 'Atlas'], ['Cost', 180, 125, 40, ''],
        [['Part', 'Supplier ID', 'Cost', 'ID', 'Name'], ['Spacer', 'S3', 180, '', ''], ['Bracket', 'S2', 125, 'S2', 'Beacon']],
        [['Part', 'Supplier ID', 'Cost', 'ID', 'Name', 'ID', 'Name'], ['Bracket', 'S2', 125, 'S2', 'Beacon', 'S2', 'Beacon']],
        [['Bracket', 'S2', 125, 'S2', 'Beacon']],
        [['S1', 'Atlas', 'S1', 'Atlas'], ['S2', 'Beacon', 'S2', 'Beacon'], ['S4', 'Cedar', 'S4', 'Cedar']],
        'S2', '#AMBIG!', 125
      ]);
      assert.deepEqual(await preview.evaluate(() => {
        const owner = nodes.find(node => node.text === 'Query a saved join');
        const named = () => namedFormulaNodes(nodes);
        const saved = '$root.$reports.$my_data';
        return {
          methods: formulaTableSuggestions(named, owner, '=' + saved + '.GET').names,
          columns: formulaTableSuggestions(named, owner, '=' + saved + '.GETVALUE("Bracket",$').names,
          row: formulaIsNamedTable(saved, named(), owner),
          oldExample: nodes.some(node => node.text === 'Notes' || /Multi-page body/.test(node.bodyHtml || ''))
        };
      }), {
        methods: ['GETROW', 'GETCOLUMN', 'GETVALUE'],
        columns: ['Part', 'Supplier_ID', 'Cost', 'ID', 'Name'], row: true, oldExample: false
      });
      const showReport = () => preview.evaluate(() => {
        const section = nodes.find(node => node.name === 'reports');
        if (section.folded) section.el.querySelector('.fold').click();
        const report = nodes.find(node => node.text === 'Query a saved join');
        report.setRolled(false, { animate: false });
        selectAndPan(report);
        renderMapLayout(true, true);
      });
      await showReport();
      const report = preview.locator('.node.selected > .body > .body-content');
      await report.getByText('Beacon', { exact: true }).first().waitFor();
      const regionRows = () => report.locator('.formula-table-result').last().locator('.formula-table-row')
        .evaluateAll(rows => rows.map(row => [...row.children].map(cell => cell.textContent)));
      const regionHeader = ['Part', 'Supplier ID', 'Cost', 'ID', 'Name', 'Supplier Code', 'Region'];
      assert.deepEqual(await regionRows(), [regionHeader, ['Bracket', 'S2', '125', 'S2', 'Beacon', 'S2', 'South']]);
      const sources = () => preview.evaluate(() => [
        nodes.find(node => node.text === 'Supplier regions').bodyHtml,
        nodes.find(node => node.text === 'Query a saved join').bodyHtml
      ]);
      const originalSources = await sources();
      const picker = preview.getByRole('combobox', { name: 'selected region', exact: true });
      const options = () => picker.locator('option').allTextContents();
      assert.deepEqual(await options(), ['North', 'South', 'West']);
      assert.equal(await picker.locator('option:checked').textContent(), 'South');
      await picker.selectOption({ label: 'North' });
      assert.deepEqual(await regionRows(), [regionHeader, ['Bolt', 'S1', '40', 'S1', 'Atlas', 'S1', 'North']]);
      assert.deepEqual(await sources(), originalSources);
      await preview.evaluate(() => {
        const supplier = nodes.find(node => node.text === 'Suppliers');
        supplier.bodyHtml = supplier.bodyHtml.replace('>Beacon<', '>Summit<');
        const regions = nodes.find(node => node.text === 'Supplier regions');
        regions.bodyHtml = regions.bodyHtml.replace('>West<', '>East<').replace('</tbody>', '<tr><td>S7</td><td>North</td></tr></tbody>');
        layoutHierarchical(nodes[0]);
      });
      assert.deepEqual(await options(), ['North', 'South', 'East']);
      assert.equal(await picker.locator('option:checked').textContent(), 'North');
      assert.equal(await report.locator('span[data-formula]').first().textContent(), 'Summit');
      assert.match(await report.locator('.formula-table-result').first().textContent(), /Summit/);
      assert.deepEqual(await regionRows(), [regionHeader, ['Bolt', 'S1', '40', 'S1', 'Atlas', 'S1', 'North']]);
    } finally {
      await preview.close();
    }
  });

  test('node properties create, update, and remove dropdown options', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 780 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Pill choices', nodes: [
        { id: 8000, titleHtml: 'Project', name: 'root' },
        { id: 8001, parentId: 8000, titleHtml: 'Open' },
        { id: 8002, parentId: 8000, titleHtml: 'Status options',
          bodyHtml: '<table data-table-variable="status_options"><tr><th>Status</th></tr><tr><td>In progress</td></tr><tr><td>Done</td></tr></table>' }
      ] }));
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      const options = properties.getByRole('textbox', { name: 'Dropdown options' });
      const apply = properties.getByRole('button', { name: 'Apply', exact: true });
      const open = async () => {
        await preview.evaluate(() => showNodeSettings(nodes.find(node => node.id === 8001)));
        await properties.getByRole('tab', { name: 'Data' }).click();
      };
      const picker = preview.getByRole('combobox', { name: 'status', exact: true });
      const choices = () => picker.locator('option').allTextContents();
      await open();
      await properties.getByRole('textbox', { name: 'Variable name' }).fill('status');
      await options.fill('=42');
      await apply.click();
      assert.match(await properties.locator('#nsChoicesStatus').textContent(), /list of text choices/);
      await options.fill('=LI');
      await properties.getByRole('option', { name: 'LIST', exact: true }).waitFor();
      await options.press('Enter');
      assert.equal(await options.inputValue(), '=LIST(');
      await options.fill('=LIST("Open","In progress","Done")');
      await apply.click();
      assert.deepEqual(await choices(), ['Open', 'In progress', 'Done']);
      await picker.selectOption('In progress');
      assert.equal(await preview.evaluate(() => evalFormula('$status', namedFormulaNodes(nodes), nodes[0])), 'In progress');

      await open();
      const source = '=TAIL($root.$status_options.GETCOLUMN($Status))';
      assert.equal(await options.inputValue(), '=LIST("Open","In progress","Done")');
      await options.fill(source);
      await apply.click();
      assert.deepEqual(await choices(), ['In progress', 'Done']);
      assert.equal(await picker.inputValue(), 'In progress');
      await picker.selectOption('Done');
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await picker.inputValue(), 'Done');

      await open();
      assert.equal(await options.inputValue(), source);
      await options.fill('');
      await apply.click();
      await picker.waitFor({ state: 'detached' });
      assert.equal(await preview.evaluate(() => nodes.find(node => node.id === 8001).el.querySelector('.title').textContent), 'Done');
    } finally {
      await preview.close();
    }
  });

  test('CHOICE uses list literals and preserves independent pill and table selections through JMM', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const show = () => preview.evaluate(() => {
        const section = nodes.find(node => node.name === 'reports');
        if (section.folded) section.el.querySelector('.fold').click();
        const note = nodes.find(node => node.text === 'Choose a region in a table');
        note.setRolled(false, { animate: false });
        selectAndPan(note);
      });
      await show();
      const pill = preview.getByRole('combobox', { name: 'selected region', exact: true });
      const table = preview.locator('.node.selected .body-content table[data-table-variable="region_choices"]');
      const cell = table.getByRole('combobox');
      const value = control => control.locator('option:checked').textContent();
      const dispatch = table.locator('tr').last().locator('td').last();
      assert.deepEqual(await cell.locator('option').allTextContents(), ['North', 'South', 'West']);
      assert.equal(await value(cell), 'South');
      assert.equal(await dispatch.textContent(), 'Local');
      await cell.selectOption({ label: 'West' });
      await pill.selectOption({ label: 'North' });
      assert.equal(await dispatch.textContent(), 'Standard');

      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      await show();
      assert.equal(await value(cell), 'West');
      assert.equal(await value(pill), 'North');
      assert.equal(await dispatch.textContent(), 'Standard');
      await preview.evaluate(() => {
        const note = nodes.find(node => node.text === 'Choose a region in a table');
        openTiptapEditor(note, 'body');
        focusTableContent(tiptapEditor, tiptapEditor.view.dom.querySelector('table').rows[1].cells[1]);
      });
      assert.equal(await table.locator('.formula-editing').textContent(), '=CHOICE(["North","South","West"],"South")');
      await preview.evaluate(() => {
        const editor = tiptapEditor;
        focusTableContent(editor, editor.view.dom.querySelector('table').rows[1].cells[0]);
      });
      assert.equal(await value(cell), 'West');
      await cell.selectOption({ label: 'South' });
      assert.equal(await dispatch.textContent(), 'Local');
      await preview.getByRole('button', { name: 'Done', exact: true }).click();
      assert.equal(await value(cell), 'South');

      const lists = await preview.evaluate(() => {
        const evaluate = expression => evalFormula(expression, namedFormulaNodes(nodes), nodes[0]);
        return [
          evaluate('["North","South","West"]'),
          evaluate('[[1,2],[3,[4,5]]]'),
          evaluate('FLATTEN([[1,2],[3,[4,5]]])'),
          evaluate('TABLE([["Part","Cost"],["Bolt",40]],{headerRow:true})').rows,
          evaluate('CHOOSE([1,2,3],2)+4'),
          evaluate('CHOICE(["North","South"],"West")').value,
          evaluate('CHOICE([["nested"]])')
        ];
      });
      assert.deepEqual(lists, [
        ['North', 'South', 'West'], [[1, 2], [3, [4, 5]]], [1, 2, 3, 4, 5],
        [['Part', 'Cost'], ['Bolt', 40]], 6, 'North', '#ERR'
      ]);
    } finally {
      await preview.close();
    }
  });

  test('MULTIPLE_CHOICE saves table selections as a list, including an empty selection', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 820 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const show = () => preview.evaluate(() => {
        const branch = nodes.find(node => node.name === 'reports');
        if (branch.folded) branch.el.querySelector('.fold').click();
        const note = nodes.find(node => node.text === 'Choose a region in a table');
        note.setRolled(false, { animate: false });
        selectAndPan(note);
      });
      const result = () => preview.evaluate(() => {
        const owner = nodes.find(node => node.text === 'Choose a region in a table');
        return evalFormula('$region_choices.GETVALUE(2,$Notify)', namedFormulaNodes(nodes), owner);
      });
      await show();
      const picker = preview.getByRole('button', { name: 'Choose options', exact: true });
      const options = preview.getByRole('dialog', { name: 'Choose options', exact: true });
      assert.deepEqual(await result(), ['Email']);
      await picker.click();
      await options.getByRole('checkbox', { name: 'Chat', exact: true }).check();
      await options.getByRole('button', { name: 'Cancel', exact: true }).click();
      assert.deepEqual(await result(), ['Email']);
      await picker.click();
      await options.getByRole('checkbox', { name: 'Chat', exact: true }).check();
      await options.getByRole('checkbox', { name: 'Review', exact: true }).check();
      await options.getByRole('button', { name: 'Apply', exact: true }).click();
      assert.deepEqual(await result(), ['Email', 'Chat', 'Review']);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      await show();
      assert.deepEqual(await result(), ['Email', 'Chat', 'Review']);
      await picker.click();
      for (const label of ['Email', 'Chat', 'Review']) await options.getByRole('checkbox', { name: label, exact: true }).uncheck();
      await options.getByRole('button', { name: 'Apply', exact: true }).click();
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      await show();
      assert.deepEqual(await result(), []);
      const typed = await preview.evaluate(() => evalFormula('MULTIPLE_CHOICE([true,1,2],[1,true])', namedFormulaNodes(nodes), nodes[0]).value);
      assert.deepEqual(typed, [true, 1]);
    } finally {
      await preview.close();
    }
  });

  test('CHILDREN queries map order, scoped fields, nested nodes, and model metadata', async () => {
    const preview = await browser.newPage();
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const values = await preview.evaluate(() => {
        const owner = nodes.find(node => node.name === 'tree_queries');
        owner.folded = true;
        const model = nodes.find(node => node.bodyType === 'model3d');
        model.parent.name = 'sample_3d';
        const context = namedFormulaNodes(nodes);
        return [
          'COLLECT(CHILDREN(),[GETVALUE($_,"title"),GETVALUE($_,"$owner"),GETVALUE($_,"body")])',
          'COLLECT(FILTER($root.$reports.$tree_queries.CHILDREN(),!GETVALUE($_,"checked")),GETVALUE($_,"title"))',
          'COLLECT(CHILDREN(),COLLECT(CHILDREN($_),GETVALUE($_,"value")))',
          'COLLECT(CHILDREN($root.$sample_3d),GETVALUE($_,"body_type"))',
          'FLATTEN(COLLECT(CHILDREN($root.$sample_3d),GETVALUE($_,"models")))',
          'COLLECT(CHILDREN(),COLLECT(CHILDREN($_),CHILDREN($_)))',
          'GETVALUE($root.$reports.$tree_queries,"missing")',
          'CHILDREN(8)'
        ].map(expr => evalFormula(expr, context, owner));
      });
      assert.deepEqual(values.slice(0, 4), [
        [['Calibrate sensors', 'Avery', 'Record the baseline.'], ['Check enclosure', 'Robin', 'Review the STL fit.']],
        ['Check enclosure'], [['Avery'], ['Robin']], ['model3d', 'richtext']
      ]);
      assert.ok(values[4].some(record => record.feature_count > 0 && Number.isInteger(record.id)));
      assert.deepEqual(values.slice(5), [[[[]], [[]]], '#REF!', '#REF!']);
      await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const reports = nodes.find(node => node.name === 'reports');
        if (reports.folded) reports.el.querySelector('.fold').click();
        const tree = nodes.find(node => node.name === 'tree_queries');
        tree.setRolled(false, { animate: false });
        selectAndPan(tree);
        renderMapLayout(true, true);
      });
      const tree = preview.locator('.node.selected > .body > .body-content');
      assert.deepEqual(await tree.locator('.formula-table-row').evaluateAll(rows =>
        rows.map(row => [...row.children].map(cell => cell.textContent))), values[0]);
      assert.equal(await tree.locator('span[data-formula]').last().textContent(), '["Check enclosure"]');
    } finally {
      await preview.close();
    }
  });

  test('formula suggestions show useful guides for JOIN, FILTER, and every supported function', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 780 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      assert.deepEqual(await preview.evaluate(() => {
        const names = [...Object.keys(formulaFunctions()), ...Object.keys(formulaListArity), ...Object.keys(formulaDateFunctions),
          ...Object.keys(formulaTableMethods),
          'JOIN', 'TABLE', 'LET', 'REF', 'CHOICE', 'MULTIPLE_CHOICE', 'CHILDREN', 'GETVALUE'];
        return names.filter(name => !formulaGuides[name]?.[0] || !formulaGuides[name]?.[1] || !formulaGuides[name]?.[2]);
      }), []);
      await preview.evaluate(() => {
        const report = nodes.find(node => node.name === 'reports');
        report.setRolled(false, { animate: false });
        report.bodyHtml = '<p>Example </p>';
        selectAndPan(report);
        openTiptapEditor(report, 'body');
      });
      const editor = preview.locator('.ProseMirror[contenteditable="true"]');
      const help = preview.locator('.formula-format-help');
      await editor.press('End');
      await preview.keyboard.type('=JO');
      await preview.getByRole('option', { name: 'JOIN', exact: true }).waitFor();
      assert.match(await help.textContent(), /order_by/);
      await preview.keyboard.press('Enter');
      const joinGuide = await help.textContent();
      assert.match(joinGuide, /leftKey, rightKey/);
      assert.match(joinGuide, /inner \(default\) keeps matching rows only/);
      assert.match(joinGuide, /left keeps all left rows/);
      assert.match(joinGuide, /right keeps all right rows/);
      assert.match(joinGuide, /full keeps all rows from both sides/);
      await editor.locator('.formula-editing').evaluate(span => {
        span.textContent = '=TABLE(FILTER($parts, $';
        window.getSelection().collapse(span.firstChild, span.textContent.length);
        tiptapEditor._updateTypingFormula();
      });
      await preview.getByRole('option', { name: '$_row', exact: true }).waitFor();
      assert.match(await help.textContent(), /keepHeader/);
      await preview.getByRole('option', { name: '$_row', exact: true }).hover();
      assert.match(await help.textContent(), /original one-based row/);
      await editor.locator('.formula-editing').evaluate(span => {
        span.textContent = '=TABLE(FILTER($parts, TRUE, {keepHeader:true}), {';
        window.getSelection().collapse(span.firstChild, span.textContent.length);
        tiptapEditor._updateTypingFormula();
      });
      assert.match(await help.textContent(), /headerColor/);
    } finally {
      await preview.close();
    }
  });

  test('TABLE presents a list of lists and supports read-only and editable nested tables', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 11, appVersion: '1.0.115', nodes: [
          { id: 811, titleHtml: 'Output', bodyW: 460, bodyH: 355, rolledUp: false,
            bodyHtml: '<p>Rendered =TABLE($params,{headerRow:true,headerColumn:true,color:"#eff7ff",headerColor:"#dbe7fb",widths:LIST(90,105)})</p>'
              + '<table><tr><td data-formula=\'=TABLE(LIST(LIST("Card",TABLE(LIST(LIST(1,2))))))\'></td><td>Editable</td></tr></table>' },
          { id: 812, parentId: 811, titleHtml: 'Data', bodyHtml:
            '<table data-table-variable="params"><thead><tr><th>Item</th><th>Value</th></tr></thead><tbody>'
            + '<tr><td>Alpha</td><td data-formula="=2*3">6</td></tr><tr><td>Beta</td><td>7</td></tr></tbody></table>' }
        ] });
        selectAndPan(nodes[0]);
      });
      assert.deepEqual(await preview.evaluate(() => {
        const named = namedFormulaNodes(nodes);
        return ['$params', 'HEAD($params,2)', '$params.GETVALUE($Beta,$Value)'].map(expr => evalFormula(expr, named, nodes[0]));
      }), [[['Item', 'Value'], ['Alpha', 6], ['Beta', 7]], [['Item', 'Value'], ['Alpha', 6]], 7]);
      const output = preview.locator('.node.selected > .body > .body-content');
      const inline = output.locator('p > :is(.formula-span, .formula-value) > .formula-table-result').first();
      await inline.waitFor();
      assert.equal(await inline.getByRole('columnheader', { name: 'Item' }).count(), 1);
      assert.equal(await inline.getByRole('rowheader', { name: 'Alpha' }).count(), 1);
      assert.equal(await inline.getByRole('cell', { name: '6' }).count(), 1);
      assert.equal(await inline.getAttribute('contenteditable'), 'false');
      assert.equal(await inline.evaluate(el => el.style.backgroundColor), 'rgb(239, 247, 255)');
      assert.equal(await inline.getByRole('columnheader', { name: 'Value' }).evaluate(el => el.style.width), '105px');
      assert.equal(await output.locator('.formula-table-result .formula-table-result').textContent(), '12');

      await preview.evaluate(() => {
        openTiptapEditor(nodes[0], 'body');
        const cell = tiptapEditor.view.dom.querySelector('table').rows[0].cells[1];
        focusTableContent(tiptapEditor, cell);
        insertEditorTable({ rows: 2, columns: 2 });
      });
      const editableNested = preview.locator('.ProseMirror table td > table').first();
      await editableNested.waitFor();
      await editableNested.locator('td').first().evaluate(cell => focusTableContent(tiptapEditor, cell));
      await preview.keyboard.insertText('Nested data');
      await preview.evaluate(() => {
        closeTiptapEditor();
        const saved = JSON.parse(MindMap.prepareJmmSave().content);
        loadJsonData(saved);
        selectAndPan(nodes[0]);
      });
      assert.equal(await output.locator('table td > table td').first().textContent(), 'Nested data');
      assert.equal(await inline.getByRole('cell', { name: '6' }).count(), 1);
      await preview.evaluate(() => {
        nodes[1].bodyHtml = nodes[1].bodyHtml.replace('=2*3', '=2*5');
        renderMapLayout(true, true);
      });
      assert.equal(await inline.getByRole('cell', { name: '10' }).count(), 1);
    } finally {
      await preview.close();
    }
  });

  test('popup menus scroll by wheel and mouse drag below a reduced visual viewport', async () => {
    const preview = await browser.newPage({ viewport: { width: 550, height: 680 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 11, nodes: [
          { id: 813, titleHtml: 'Menu space', bodyW: 385, bodyH: 185, rolledUp: false,
            bodyHtml: '<table><tr><td>Alpha</td><td>Beta</td></tr></table>' }
        ] });
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await preview.locator('.ProseMirror td').first().click();
      await preview.getByRole('button', { name: 'Table cell actions' }).click();
      const menu = preview.getByRole('menu', { name: 'Table cell actions' });
      await preview.evaluate(() => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: 270 });
        visualViewport.dispatchEvent(new Event('resize'));
      });
      const bounds = await menu.boundingBox();
      assert.ok(bounds.y >= 40 && bounds.y + bounds.height <= 270);
      const scroll = () => menu.evaluate(el => el.scrollTop);
      await menu.hover({ position: { x: 50, y: 60 } });
      await preview.mouse.wheel(0, 120);
      await preview.waitForFunction(() => document.getElementById('tableCellMenu').scrollTop > 0);
      const moved = await scroll();
      assert.ok(moved > 0);
      await preview.mouse.move(bounds.x + 55, bounds.y + 95);
      await preview.mouse.down();
      await preview.mouse.move(bounds.x + 55, bounds.y + 25, { steps: 6 });
      await preview.mouse.up();
      assert.ok(await scroll() > moved, 'drag should scroll without selecting a menu item');
      assert.equal(await preview.locator('.ProseMirror td').count(), 2);
      await preview.evaluate(() => {
        closeTiptapEditor();
        const node = nodes[0];
        selectAndPan(node);
        const anchor = node.el.querySelector('.dots');
        showNodeMenu(node, anchor);
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: 155 });
        visualViewport.dispatchEvent(new Event('resize'));
      });
      const nodeMenu = preview.locator('#menu');
      assert.ok(await nodeMenu.evaluate(el => el.scrollHeight > el.clientHeight && el.getBoundingClientRect().bottom <= 155));
      await nodeMenu.hover({ position: { x: 45, y: 45 } });
      await preview.mouse.wheel(0, 80);
      await preview.waitForFunction(() => document.getElementById('menu').scrollTop > 0);
    } finally {
      await preview.close();
    }
  });

  test('formula arithmetic functions evaluate and compose', async () => {
    const cases = [
      ['DIV(17, 5)', 3.4], ['MOD(17, 5)', 2], ['DIV(-17, 5)', -3.4], ['MOD(-17, 5)', -2],
      ['DIV(17, -5)', -3.4], ['MOD(17, -5)', 2], ['DIV(5.5, 2)', 2.75], ['MOD(5.5, 2)', 1.5],
      ['DIV(17, 0)', '#NUM'], ['MOD(17, 0)', '#NUM'], ['SQR(-3.5)', 12.25],
      ['INT(DIV(17, 5))', 3], ['INT(DIV(-17, 5))', -3], ['INT(0)', 0],
      ['ROUND(2.5)', 3], ['ROUND(-2.5)', -3], ['ROUND(DIV(2, 3), 2)', .67], ['ROUND(2.54, 1) + 1', 3.5],
      ['SQRT(12.25)', 3.5], ['SQRT(-1)', '#NUM'], ['SUB(2, 3.5)', -1.5],
      ['MUL(-1.5, 4)', -6], ['SUB(MUL(SQRT(SQR(-4)), 3), MOD(5, 3))', 10],
      ['ADD(1, [2, [3]], "4", "ignored")', 10], ['ADD()', 0],
      ['EXP(0)', 1], ['LN(EXP(2))', 2], ['LN(0)', '#NUM'], ['EXP(1000)', '#NUM'],
      ['POWER(2, 3)', 8], ['POW(2, 3)', 8],
      ['LOG(1000)', 3], ['LOG(32, 2)', 5], ['LOG(64, 4)', 3],
      ['LOG(10, 0)', '#NUM'], ['LOG(10, 1)', '#NUM'], ['LOG(-10)', '#NUM'],
      ['VAR(2, 4, 6)', 4], ['VAR([1, [2, 3]], "4", "")', 5 / 3],
      ['VAR(4, 4, 4)', 0], ['VAR(4, "ignored")', '#NUM'], ['VAR()', '#NUM']
    ];
    const values = await page.evaluate(expressions => expressions.map(expression => evalFormula(expression, {})),
      cases.map(([expression]) => expression));
    assert.deepEqual(values, cases.map(([, value]) => value));
  });
  test('formula numeric bases parse and convert between literals and text', async () => {
    const cases = [
      ['5+0x5+0o5+0b101', '0x14'], ['0XAf - 0B11 + 0O10', '0xB4'], ['-0x5 * 0o2', '-0xA'],
      ['DEC("0x1f")', 31], ['DEC(" -0b101 ")', -5], ['DEC("1e2")', 100],
      ['HEX(255)', '0xff'], ['OCT("0xf")', '0o17'], ['BIN(0o17)', '0b1111'], ['BIN(0)', '0b0'],
      ['BIN(-0x5)', '-0b101'], ['DEC(BIN(-5))', -5], ['HEX(OCT(BIN(255)))', '0xff'],
      ['DEC("0b102")', '#NUM'], ['0b102', '#ERR'], ['0o128', '#ERR'], ['0x', '#ERR'],
      ['HEX(5.5)', '#NUM'], ['0x20000000000000', '#NUM'], ['DEC("")', '#NUM'],
      ['$offset + 2', '-0x3'], ['CONCAT("Part ", "0x5")', 'Part 0x5']
    ];
    const values = await page.evaluate(expressions => {
      const named = { offset: { titleHtml: '-0x5' } };
      return expressions.map(expression => evalFormula(expression, named));
    }, cases.map(([expression]) => expression));
    assert.deepEqual(values, cases.map(([, value]) => value));
  });
  test('formula arithmetic preserves the largest input base', async () => {
    const cases = [
      ['SUM(0x5, 0b101)', '0xA'], ['SUM(0o7, 0b1)', '0o10'], ['SUM(0b1, 0b11)', '0b100'],
      ['SUM(0b1, 5)', 6], ['SUM(0o7, 0b1, 8)', 16], ['SUM(0x5, 5)', '0xA'],
      ['MUL(SUM([0o2, 0b11]), 0b10)', '0o12'], ['SUB(0x2, 0b110)', '-0x4'],
      ['DIV(0x5,0b10)', 2.5], ['MUL(DIV(0x5,0b10),0b10)', '0x5'],
      ['SUM(HEX(5), BIN(5))', '0xA'], ['SUM("0x5", "-0b101")', '0x0'],
      ['DEC(SUM(0x5, 0b101))', 10], ['BIN(SUM(0x5, 0b101))', '0b1010'],
      ['SUM(DEC(0x5), 0o5)', 10], ['SUM($numbers:1)', '0xA'],
      ['IF(0x0, 0x7, 0b1)', '0b1'], ['OR(0x0, 0b1)', true], ['0xA === 0b1010', true],
      ['COUNT(0x5, 0b101)', 2], ['FORMAT("{:.2f}", 0xA)', '10.00']
    ];
    const values = await page.evaluate(expressions => {
      const named = { numbers: { children: [{ titleHtml: '0x5' }, { titleHtml: '0b101' }] } };
      return expressions.map(expression => evalFormula(expression, named));
    }, cases.map(([expression]) => expression));
    assert.deepEqual(values, cases.map(([, value]) => value));
    const title = await page.evaluate(() => {
      const note = createNode('=SUM(0x5,0b101)', 400, 260, nodes[0]);
      evaluateFormulas();
      return note.el.querySelector('.title').textContent;
    });
    assert.equal(title, '0xA');
  });
  test('formula CONCAT works', async () => {
    const r = await page.evaluate(() => evalFormula('CONCAT("a", "b")', {}));
    if (r !== 'ab') throw new Error('expected ab, got ' + r);
  });
  test('formula error returns #ERR', async () => {
    const r = await page.evaluate(() => evalFormula('INVALID(', {}));
    if (!String(r).includes('ERR')) throw new Error('expected error, got ' + r);
  });

  // === Depth Ranges ===
  test('range :1 collects children', async () => {
    const r = await page.evaluate(() => {
      const p = nodes[0];
      p.name = 'root';
      p.folded = false;
      createNode('5', 400, 100, p);
      return evalFormula('COUNT($root:1)', { root: p });
    });
    if (+r < 1) throw new Error('count too low: ' + r);
  });
  test('range :* collects all', async () => {
    const r = await page.evaluate(() => {
      const p = nodes[0];
      p.folded = false;
      p.name = 'root';
      return evalFormula('COUNT($root:1:*)', { root: p });
    });
    if (+r < 1) throw new Error('count too low: ' + r);
  });
  test('range :1:2 collects range', async () => {
    const r = await page.evaluate(() => {
      const p = nodes[0];
      p.folded = false;
      return evalFormula('COUNT($root:1:2)', { root: p });
    });
    if (+r < 1) throw new Error('count too low: ' + r);
  });

  // === Progress Bar ===
  test('progress bar renders gradient', async () => {
    await page.evaluate(() => {
      nodes[0].checkEnabled = true;
      nodes[0].checkProgress = true;
      nodes[0]._progress = 0.5;
      updateCheckDisplay(nodes[0]);
    });
    const bg = await page.$eval('.chk', el => el.style.background);
    if (!bg.includes('gradient')) throw new Error('no gradient');
  });
  test('checkbox toggles', async () => {
    const checked = await page.evaluate(() => {
      const n = nodes[0];
      n.checkEnabled = true;
      n.checked = true;
      const chk = n.el.querySelector('.chk');
      if (chk) chk.classList.toggle('checked', true);
      return chk ? chk.classList.contains('checked') : false;
    });
    if (!checked) throw new Error('not checked');
  });
  test('summary calculates ratio', async () => {
    const ratio = await page.evaluate(() => {
      const p = nodes[0];
      p.checkEnabled = true;
      p.checkSummary = true;
      p.children.forEach(c => { c.checkEnabled = true; c.checked = true; });
      updateCheckDisplay(p);
      return p._progress;
    });
    if (ratio !== 1) throw new Error('ratio wrong: ' + ratio);
  });

  // === Table Formulas ===
  test('table cell menu edits rows, columns, and background on touch', async () => {
    const tablePage = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    tablePage.setDefaultTimeout(6000);
    try {
      await tablePage.goto(MAP_URL);
      for (const typed of [false, true]) {
        await tablePage.evaluate(typed => {
          const node = {
            id: 700, titleHtml: 'Budget table', rolledUp: false, bodyW: 345, bodyH: 210,
            bodyHtml: '<p>Budget detail</p><table><thead><tr><th>Task</th><th>Qty</th><th>Owner</th></tr></thead>'
              + '<tbody><tr><td>Alpha</td><td data-formula="=SUM(3,5)">8</td><td>Dev</td></tr>'
              + '<tr><td>Beta</td><td>4</td><td>QA</td></tr></tbody></table>'
          };
          if (typed) {
            node.tableSchema = [{ name: 'Task', type: 'text' }, { name: 'Qty', type: 'number' }, { name: 'Owner', type: 'text' }];
            node.tableRows = [{ Task: 'Alpha', Qty: 8, Owner: 'Dev' }, { Task: 'Beta', Qty: 4, Owner: 'QA' }];
          }
          loadJsonData({ schemaVersion: 2, name: 'Table cell test', nodes: [node] });
          select(nodes[0]);
          openTiptapEditor(nodes[0], 'body');
        }, typed);
        if (typed) await tablePage.getByRole('button', { name: 'Maximize', exact: true }).tap();
        const editor = tablePage.locator('.ProseMirror[contenteditable="true"]');
        const table = editor.locator('table');
        const cell = label => table.getByText(label, { exact: true });
        const contents = () => table.evaluate(el => [...el.rows].map(row => [...row.cells].map(td => td.textContent.trim())));
        const action = async (target, label) => {
          await cell(target).tap({ position: { x: 8, y: 14 } });
          await tablePage.getByRole('button', { name: 'Table cell actions' }).tap();
          await tablePage.getByRole('menuitem', { name: label, exact: true }).tap();
        };

        await action('Alpha', 'Change cell background color');
        await tablePage.locator('#colorPickerMenu [data-color="#43a047"]').tap();
        assert.equal(await cell('Alpha').evaluate(el => el.style.backgroundColor), 'rgb(67, 160, 71)');
        assert.equal(await cell('Beta').evaluate(el => el.style.backgroundColor), '');
        await action('Alpha', 'Change cell background color');
        assert.equal(await tablePage.locator('#colorPickerMenu [aria-pressed="true"]').getAttribute('data-color'), '#43a047');
        await tablePage.locator('#colorPickerMenu').getByRole('button', { name: 'Cancel', exact: true }).tap();
        await action('Alpha', 'Insert column after');
        const inserted = await contents();
        assert.equal(inserted[1].length, 4);
        assert.deepEqual(inserted[1], ['Alpha', '', '8', 'Dev']);
        await action('Owner', 'Delete column');
        assert.deepEqual((await contents())[1], ['Alpha', '', '8']);
        await action('Alpha', 'Insert row before');
        assert.ok((await contents())[1].every(value => value === ''));
        assert.equal((await contents())[2][0], 'Alpha');
        await action('Alpha', 'Insert row after');
        assert.ok((await contents())[3].every(value => value === ''));
        assert.equal((await contents())[4][0], 'Beta');
        await action('Beta', 'Delete row');
        assert.equal((await contents()).length, 4);
        assert.equal(await cell('Beta').count(), 0);
        assert.equal(await table.getByText('8', { exact: true }).evaluate(el => el.closest('td').dataset.formula), '=SUM(3,5)');

        await tablePage.getByRole('button', { name: 'Done', exact: true }).tap();
        const saved = await tablePage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
        assert.doesNotMatch(saved.nodes[0].bodyHtml, /tableCellActions|tableCellMenu/);
        assert.match(saved.nodes[0].bodyHtml, /background-color: rgb\(67, 160, 71\)/);
        if (typed) {
          assert.equal(saved.nodes[0].tableSchema.length, 3);
          assert.equal(saved.nodes[0].tableSchema[1].name, 'Column 4');
          assert.equal(saved.nodes[0].tableRows.length, 3);
          assert.equal(saved.nodes[0].tableRows[1].Qty, 8);
        }
        await tablePage.evaluate(data => loadJsonData(data), saved);
        assert.equal(await tablePage.locator('.node .body-content table').getByText('Alpha', { exact: true })
          .evaluate(el => el.closest('td').style.backgroundColor), 'rgb(67, 160, 71)');
        assert.equal(await tablePage.getByRole('button', { name: 'Table cell actions' }).count(), 0);
      }
    } finally {
      await tablePage.close();
    }
  });

  test('table edge handles reorder typed rows and columns and append from the star buttons', async () => {
    const preview = await browser.newPage({ viewport: { width: 1060, height: 800 } });
    preview.setDefaultTimeout(9000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 11, name: 'Table edge controls', nodes: [{
          id: 809, titleHtml: 'Parts', bodyW: 520, bodyH: 290, rolledUp: false,
          tableSchema: [{ name: 'Part', type: 'text' }, { name: 'Qty', type: 'number' }, { name: 'Cost', type: 'number' }],
          tableRows: [{ Part: 'Alpha', Qty: 12, Cost: 12 }, { Part: 'Beta', Qty: 12, Cost: 21 }, { Part: 'Gamma', Qty: 2, Cost: 8 }],
          bodyHtml: '<table data-table-variable="parts" data-table-sizing="content" style="table-layout:auto;width:max-content">'
            + '<colgroup><col style="width:95px"><col data-table-column="qty" style="width:75px">'
            + '<col data-table-column="cost" style="width:130px;background-color:#ffeb3b"></colgroup>'
            + '<thead><tr><th>Part</th><th>Qty</th><th>Cost</th></tr></thead><tbody>'
            + '<tr data-table-row="alpha"><td>Alpha</td><td data-formula="=RIGHT($_)">12</td><td>12</td></tr>'
            + '<tr data-table-row="beta"><td>Beta</td><td data-formula="=UP($_)">12</td><td>21</td></tr>'
            + '<tr data-table-row="gamma"><td>Gamma</td><td>2</td><td>8</td></tr></tbody></table>'
        }] });
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const editor = preview.locator('.ProseMirror[contenteditable="true"]');
      const table = editor.locator('table');
      const edge = name => editor.getByRole('button', { name, exact: true });
      const contents = () => table.evaluate(el => [...el.rows].map(row => [...row.cells].map(cell => cell.textContent)));
      const state = (row, col) => table.evaluate((el, [row, col]) => {
        const cell = el.rows[row].cells[col];
        return [cell.dataset.formula, cell.textContent];
      }, [row, col]);
      const center = async locator => {
        const box = await locator.boundingBox();
        assert.ok(box && box.width && box.height);
        return [box.x + box.width / 2, box.y + box.height / 2];
      };
      async function drag(from, to, [dx, dy]) {
        const start = await center(edge(from));
        const end = await center(edge(to));
        await preview.mouse.move(...start);
        await preview.mouse.down();
        await preview.mouse.move(end[0] + dx, end[1] + dy, { steps: 7 });
        await table.locator('.table-order-marker').waitFor({ state: 'visible' });
        await preview.mouse.up();
        await table.locator('.table-order-marker').waitFor({ state: 'detached' });
      }

      await drag('Reorder row 2', 'Reorder row 4', [0, 10]);
      assert.deepEqual((await contents()).map(row => row[0]), ['Part', 'Beta', 'Gamma', 'Alpha']);
      assert.deepEqual(await state(1, 1), ['=DOWN($_, 2)', '12']);

      await drag('Reorder column 3', 'Reorder column 2', [-12, 0]);
      assert.deepEqual(await contents(), [
        ['Part', 'Cost', 'Qty'], ['Beta', '21', '12'], ['Gamma', '8', '2'], ['Alpha', '12', '12']
      ]);
      assert.deepEqual(await state(3, 2), ['=LEFT($_, 1)', '12']);
      assert.deepEqual(await table.evaluate(el => [...el.querySelectorAll('col')].map(col =>
        [col.dataset.tableColumn ?? null, col.style.width, col.style.backgroundColor])),
      [[null, '95px', ''], ['cost', '130px', 'rgb(255, 235, 59)'], ['qty', '75px', '']]);

      await edge('Add column').click();
      assert.deepEqual((await contents())[0], ['Part', 'Cost', 'Qty', 'Column 4']);
      await edge('Add row').click();
      await preview.keyboard.insertText('Delta');
      assert.deepEqual((await contents()).at(-1), ['Delta', '', '', '']);
      assert.equal(await table.locator('col').last().getAttribute('data-table-width'), 'auto');

      await preview.evaluate(() => {
        closeTiptapEditor();
        const saved = JSON.parse(MindMap.prepareJmmSave().content);
        if (/table-editor-control|table-order-marker/.test(saved.nodes[0].bodyHtml)) throw new Error('Editor controls leaked into the JMM');
        loadJsonData(saved);
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      assert.deepEqual(await contents(), [
        ['Part', 'Cost', 'Qty', 'Column 4'], ['Beta', '21', '12', ''], ['Gamma', '8', '2', ''],
        ['Alpha', '12', '12', ''], ['Delta', '', '', '']
      ]);
      assert.deepEqual(await preview.evaluate(() => [
        ...nodes[0].tableSchema.map(column => column.name),
        evalFormula('$parts.GETVALUE($alpha,$cost)', namedFormulaNodes(nodes), nodes[0]),
        evalFormula('$parts.GETVALUE($beta,$qty)', namedFormulaNodes(nodes), nodes[0])
      ]), ['Part', 'Cost', 'Qty', 'Column 4', 12, 12]);
    } finally {
      await preview.close();
    }
  });

  test('table edge handles reorder on a narrow touch screen and append to a ragged table', async () => {
    const preview = await browser.newPage({ viewport: { width: 390, height: 805 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(9000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 11, nodes: [{
          id: 810, titleHtml: 'Compact table', bodyW: 330, bodyH: 260, rolledUp: false,
          bodyHtml: '<table style="table-layout:fixed;width:180px"><colgroup><col style="width:80px"><col style="width:100px"></colgroup>'
            + '<thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></tbody></table>'
        }] });
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const table = preview.locator('.ProseMirror table');
      const edge = name => table.getByRole('button', { name, exact: true });
      const contents = () => table.evaluate(el => [...el.rows].map(row => [...row.cells].map(cell => cell.textContent)));
      const first = await edge('Reorder column 1').boundingBox();
      const second = await edge('Reorder column 2').boundingBox();
      const session = await preview.context().newCDPSession(preview);
      const y = Math.round(first.y + first.height / 2);
      const x1 = Math.round(first.x + first.width / 2), x2 = Math.round(second.x + second.width / 2 + 10);
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y }] });
      for (const fraction of [.25, .5, .75, 1]) {
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: Math.round(x1 + (x2 - x1) * fraction), y }] });
      }
      await table.locator('.table-order-marker').waitFor({ state: 'visible' });
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.deepEqual(await contents(), [['B', 'A'], ['b', 'a'], ['', 'c']]);

      await edge('Add column').tap();
      assert.deepEqual(await contents(), [['B', 'A', ''], ['b', 'a', ''], ['', 'c', '']]);
      await edge('Add row').tap();
      assert.deepEqual((await contents()).at(-1), ['', '', '']);
      assert.deepEqual(await preview.evaluate(() => {
        const cell = editorTableCell();
        return [cell.parentElement.rowIndex, cell.cellIndex];
      }), [3, 0]);
    } finally {
      await preview.close();
    }
  });

  test('new table columns grow to their longest text and manual widths survive a JMM reopen', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 11, name: 'Column sizing', nodes: [
          { id: 805, titleHtml: 'Column sizing', bodyW: 700, bodyH: 250, rolledUp: false }
        ] });
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
        insertEditorTable({ rows: 2, columns: 2 });
      });
      const table = preview.locator('.ProseMirror table');
      const cell = (row, column) => table.locator('tr').nth(row).locator('td').nth(column);
      const width = loc => loc.evaluate(el => el.offsetWidth);
      const type = async (target, text) => {
        await target.evaluate(cell => focusTableContent(tiptapEditor, cell));
        await preview.keyboard.insertText(text);
      };
      const initial = await width(cell(0, 0));
      await type(cell(0, 0), 'Text that outgrows its original column');
      const expanded = await width(cell(0, 0));
      assert.ok(expanded > initial + 80);
      assert.equal(await width(cell(1, 0)), expanded);
      await type(cell(1, 0), 'The longest text in this column controls both cell widths');
      const longest = await width(cell(1, 0));
      assert.ok(longest > expanded);
      assert.equal(await width(cell(0, 0)), longest);
      const placedOnOneLine = await cell(1, 0).evaluate(td => {
        const range = document.createRange();
        range.selectNodeContents(td.firstChild);
        return new Set([...range.getClientRects()].map(rect => rect.top)).size;
      });
      assert.equal(placedOnOneLine, 1);
      const grip = table.locator('.col-grip').first();
      const point = await grip.boundingBox();
      await preview.mouse.move(point.x + point.width / 2, point.y + point.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(point.x + point.width / 2 - 70, point.y + point.height / 2, { steps: 4 });
      await preview.mouse.up();
      const fixed = await width(cell(0, 0));
      assert.ok(fixed < longest - 40);
      await type(cell(0, 0), 'A much longer prefix that should wrap at the manually set width. ');
      assert.equal(await width(cell(0, 0)), fixed);
      await preview.evaluate(() => {
        closeTiptapEditor();
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      assert.equal(await width(cell(0, 0)), fixed);
      const second = await width(cell(0, 1));
      await type(cell(0, 1), 'This column can still grow after opening the saved map');
      assert.ok(await width(cell(0, 1)) > second + 100);
      assert.equal(await width(cell(0, 0)), fixed);
      await cell(0, 1).evaluate(td => changeTableStructure('insertColumnAfter', td));
      const inserted = await width(cell(0, 2));
      await type(cell(0, 2), 'A newly inserted column expands while you type');
      assert.ok(await width(cell(0, 2)) > inserted + 90);
    } finally {
      await preview.close();
    }
  });

  test('columns inserted before and after stay usable on narrow touch screens', async () => {
    const tablePage = await browser.newPage({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
    tablePage.setDefaultTimeout(6000);
    try {
      await tablePage.goto(MAP_URL);
      await tablePage.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          nodes: [{
            id: 700, titleHtml: 'Compact table', rolledUp: false, bodyW: 200, bodyH: 155,
            bodyHtml: '<table style="table-layout:fixed;width:170px"><colgroup>'
              + '<col style="width:85px"><col style="width:85px"></colgroup>'
              + '<tbody><tr><td>First</td><td>Second</td></tr><tr><td>A</td><td>B</td></tr></tbody></table>'
          }]
        });
        select(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const editor = tablePage.locator('.ProseMirror[contenteditable="true"]');
      const table = editor.locator('table');
      const widths = () => table.evaluate(el => [...el.rows[0].cells].map(cell => cell.offsetWidth));
      const insert = async (side, text) => {
        await table.getByText('Second', { exact: true }).tap({ position: { x: 8, y: 14 } });
        await tablePage.getByRole('button', { name: 'Table cell actions' }).tap();
        await tablePage.getByRole('menuitem', { name: 'Insert column ' + side, exact: true }).tap();
        await tablePage.keyboard.type(text);
      };
      const originalWidths = await widths();
      await insert('after', 'column3');
      const third = table.getByText('column3', { exact: true });
      const details = await third.evaluate(cell => {
        const scroller = cell.closest('.body-content');
        const range = document.createRange();
        range.selectNodeContents(cell.firstChild);
        const lines = new Set([...range.getClientRects()].map(rect => rect.top));
        return {
          width: cell.offsetWidth,
          index: cell.cellIndex,
          lines: lines.size,
          border: getComputedStyle(cell).borderRightStyle,
          visible: cell.getBoundingClientRect().right <= scroller.getBoundingClientRect().right
        };
      });
      assert.equal(details.index, 2);
      assert.ok(details.width >= 80);
      assert.equal(details.lines, 1);
      assert.equal(details.border, 'solid');
      assert.ok(details.visible);
      assert.deepEqual((await widths()).slice(0, 2), originalWidths);

      await insert('before', 'new');
      assert.deepEqual(await table.evaluate(el => [...el.rows].map(row => [...row.cells].map(cell => cell.textContent))), [
        ['First', 'new', 'Second', 'column3'],
        ['A', '', 'B', '']
      ]);
      assert.ok((await widths())[1] >= 80);
      await tablePage.getByRole('button', { name: 'Done', exact: true }).tap();
      const saved = await tablePage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      await tablePage.evaluate(data => loadJsonData(data), saved);
      const restored = tablePage.locator('.body-content table');
      assert.deepEqual(await restored.evaluate(el => [...el.rows[0].cells].map(cell => cell.textContent)), [
        'First', 'new', 'Second', 'column3'
      ]);
      assert.ok(await restored.getByText('column3', { exact: true }).evaluate(cell => cell.offsetWidth) >= 80);
      assert.equal(await tablePage.locator('.node').evaluate(el => el.offsetWidth), 200);
    } finally {
      await tablePage.close();
    }
  });

  test('table formula restores on edit and recalculates when leaving the cell', async () => {
    const preview = await browser.newPage({ viewport: { width: 430, height: 840 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{
          id: 927, titleHtml: 'Formula table', bodyW: 350, bodyH: 205, rolledUp: false,
          bodyHtml: '<table><tr><td data-formula="=SUM(1,2)">3</td><td>3</td>'
            + '<td><span class="formula-span" data-formula="=2*4">8</span></td></tr></table>'
        }] });
        selectAndPan(nodes[0]);
      });
      const open = () => preview.evaluate(() => { openTiptapEditor(nodes[0], 'body'); });
      const editor = preview.locator('.ProseMirror[contenteditable="true"]');
      const cell = i => editor.locator('td').nth(i);
      const replaceFormula = async value => {
        await cell(0).locator('.formula-editing').evaluate(span => {
          const range = document.createRange();
          range.selectNodeContents(span);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        });
        await preview.keyboard.insertText(value);
      };
      const done = () => preview.getByRole('button', { name: 'Done', exact: true }).tap();
      await open();
      await cell(1).tap();
      assert.equal(await cell(0).textContent(), '3');
      await cell(0).tap();
      assert.equal(await cell(0).textContent(), '=SUM(1,2)');
      await replaceFormula('=SUM(MAX(1,2), 5)');
      assert.equal(await cell(0).textContent(), '=SUM(MAX(1,2), 5)');
      // A caret entering a different cell also switches the active formula.
      await cell(2).evaluate(cell => window.getSelection().collapse(cell, 0));
      await cell(2).getByText('=2*4', { exact: true }).waitFor();
      assert.equal(await cell(0).textContent(), '7');
      assert.equal(await cell(0).evaluate(cell => getComputedStyle(cell).fontStyle), 'italic');
      assert.equal(await cell(1).textContent(), '3');
      assert.equal(await cell(1).getAttribute('data-formula'), null);
      await cell(0).tap();
      assert.equal(await cell(2).textContent(), '8');
      await done();
      assert.match(await preview.evaluate(() => nodes[0].bodyHtml), /data-formula="=SUM\(MAX\(1,2\), 5\)">7/);
      await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        selectAndPan(nodes[0]);
      });
      await open();
      await cell(0).tap();
      assert.equal(await cell(0).textContent(), '=SUM(MAX(1,2), 5)');
      await replaceFormula('12');
      await cell(1).tap();
      assert.equal(await cell(0).textContent(), '12');
      assert.equal(await cell(0).getAttribute('data-formula'), null);
      await done();
      assert.equal(await preview.locator('.body-content td').first().textContent(), '12');
    } finally {
      await preview.close();
    }
  });
  test('table formula evaluates', async () => {
    const r = await page.evaluate(() => {
      const n = createNode('t', 300, 300, nodes[0]);
      n.bodyHtml = '<table><tr><td>=1+1</td></tr></table>';
      n.el.querySelector('.body-content').innerHTML = n.bodyHtml;
      updateTableFormulas();
      return n.el.querySelector('td').textContent;
    });
    if (r !== '2') throw new Error('expected 2, got ' + r);
  });
  test('table formula stores original', async () => {
    const r = await page.evaluate(() => {
      const n = createNode('t2', 300, 350, nodes[0]);
      n.bodyHtml = '<table><tr><td>=SUM(1,2)</td></tr></table>';
      n.el.querySelector('.body-content').innerHTML = n.bodyHtml;
      updateTableFormulas();
      return n.el.querySelector('td').dataset.formula;
    });
    if (!r || !r.includes('SUM')) throw new Error('formula not stored');
  });

  // === JMM Import ===
  test('Android Drive explains a disabled API using the project number from Google', async () => {
    const preview = await browser.newPage();
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.href = 'mindnote:map-library';", 'queueMicrotask(window.testLibraryRequest);')
          .replace("location.href = interactive ? 'mindnote:drive-connect' : 'mindnote:drive-resume';",
            'queueMicrotask(() => MindMap.finishDriveAuthorization({ authorized: true }));');
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        window.testLibraryRequest = () => {
          const request = MindMap.getNativeMapLibraryRequest();
          MindMap.finishNativeMapLibraryRequest(request.action === 'drive-http' ? {
            driveStatus: 403, driveError: {
              errors: [{ reason: 'accessNotConfigured' }],
              details: [{ reason: 'SERVICE_DISABLED', metadata: { consumer: 'projects/1234567890' } }]
            }
          } : { maps: [], folders: [] });
        };
        MindMap.enableNativeMapLibrary(null, null);
        MindMap.enableNativeDrive();
      });
      await preview.locator('#tbBack').click();
      const manager = preview.getByRole('dialog', { name: 'My maps' });
      await manager.getByRole('button', { name: 'Google Drive', exact: true }).click();
      await manager.getByRole('button', { name: 'Connect Google Drive', exact: true }).click();
      await manager.getByText('Enable the Google Drive API in the MindNote Google Cloud project 1234567890, then reconnect Google Drive.', { exact: true }).waitFor();
    } finally {
      await preview.close();
    }
  });

  test('Android Drive resumes after starting offline and recovers an expired session', async () => {
    const preview = await browser.newPage();
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.href = 'mindnote:map-library';", 'queueMicrotask(window.testLibraryRequest);')
          .replace("location.href = interactive ? 'mindnote:drive-connect' : 'mindnote:drive-resume';",
            'queueMicrotask(window.testAuthorizeDrive);');
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
        localStorage.setItem('mindnote-drive-connected', 'yes');
        window.testDriveAuthorizations = 0;
        window.testAuthorizeDrive = () => {
          window.testDriveAuthorizations++;
          MindMap.finishDriveAuthorization({ authorized: true });
        };
        window.testLibraryRequest = () => {
          const request = MindMap.getNativeMapLibraryRequest();
          if (request.action !== 'drive-http') {
            MindMap.finishNativeMapLibraryRequest({ maps: [], folders: [] });
          } else if (window.testExpiredDrive) {
            window.testExpiredDrive = false;
            MindMap.finishNativeMapLibraryRequest({ driveStatus: 401 });
          } else if (request.path.startsWith('/drive/v3/about')) {
            MindMap.finishNativeMapLibraryRequest({ data: { user: { permissionId: 'resumed-user' } } });
          } else {
            const files = request.path.includes('mindNoteStore') ? [{ id: 'saved-drive-folder' }] : [];
            MindMap.finishNativeMapLibraryRequest({ data: { files } });
          }
        };
        MindMap.enableNativeMapLibrary(null, null);
        MindMap.enableNativeDrive();
      });
      await preview.locator('#tbBack').click();
      const manager = preview.getByRole('dialog', { name: 'My maps' });
      await manager.getByRole('button', { name: 'Google Drive', exact: true }).click();
      await manager.getByRole('button', { name: 'Connect Google Drive', exact: true }).waitFor();
      assert.equal(await preview.evaluate(() => window.testDriveAuthorizations), 0);
      await preview.evaluate(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
        window.dispatchEvent(new Event('online'));
      });
      const sync = manager.getByRole('button', { name: 'Sync now', exact: true });
      await sync.waitFor();
      await preview.evaluate(() => { window.testExpiredDrive = true; });
      await sync.click();
      await manager.getByText('Reconnect Google Drive to continue syncing.', { exact: true }).waitFor();
      await preview.evaluate(() => {
        const now = Date.now.bind(Date);
        Date.now = () => now() + 6000;
        window.dispatchEvent(new Event('focus'));
      });
      await sync.waitFor();
      assert.equal(await preview.evaluate(() => window.testDriveAuthorizations), 2);
    } finally {
      await preview.close();
    }
  });

  test('Google Drive library sync merges independent cards and keeps a local copy for conflicting edits', async () => {
    const first = await browser.newPage();
    const second = await browser.newPage();
    const third = await browser.newPage();
    const html = await readFile(fileURLToPath(MAP_URL), 'utf8');
    const files = new Map();
    let sequence = 0;
    let apiEnabled = false;
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS' };
    const expose = ({ bytes, ...file }) => file;
    const addFile = (metadata, bytes) => {
      const id = 'drive' + ++sequence;
      const file = { ...metadata, id, version: '1', size: String(bytes?.length || 0), bytes, md5Checksum: id,
        modifiedTime: new Date(1700000000000 + sequence * 1000).toISOString() };
      files.set(id, file);
      return expose(file);
    };
    async function openDevice(page) {
      page.setDefaultTimeout(10000);
      await page.addInitScript(() => {
        window.prompt = () => '123-mindnote.apps.googleusercontent.com';
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
        window.google = { accounts: { oauth2: { initTokenClient: options => ({
          requestAccessToken: () => options.callback({ access_token: 'test-drive-access', expires_in: 3600 })
        }) } } };
      });
      await page.route('http://localhost:57189/mindmap.html', route => route.fulfill({ body: html, contentType: 'text/html' }));
      await page.route('https://www.googleapis.com/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        const method = request.method();
        const json = value => route.fulfill({ json: value, headers });
        if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
        if (url.pathname.endsWith('/about')) {
          if (!apiEnabled) return route.fulfill({ status: 403, headers, json: {
            error: { errors: [{ reason: 'accessNotConfigured' }] }
          } });
          return json({ user: { permissionId: 'drive-user', displayName: 'Test user' } });
        }
        if (url.pathname.startsWith('/upload/')) {
          const payload = request.postDataBuffer();
          const boundary = request.headers()['content-type'].split('boundary=')[1];
          const jsonStart = payload.indexOf('\r\n\r\n') + 4;
          const jsonEnd = payload.indexOf('\r\n--' + boundary, jsonStart);
          const dataStart = payload.indexOf('\r\n\r\n', jsonEnd) + 4;
          const dataEnd = payload.lastIndexOf('\r\n--' + boundary);
          return json(addFile(JSON.parse(payload.subarray(jsonStart, jsonEnd)), payload.subarray(dataStart, dataEnd)));
        }
        if (url.pathname === '/drive/v3/files') {
          if (method === 'POST') return json(addFile(request.postDataJSON()));
          const q = url.searchParams.get('q');
          const folder = q.match(/'([^']+)' in parents/)?.[1];
          const properties = [...q.matchAll(/key='([^']+)' and value='([^']+)'/g)];
          const trashed = q.startsWith('trashed = true');
          return json({ files: [...files.values()].filter(file => !!file.trashed === trashed &&
            (!folder || file.parents?.includes(folder)) &&
            properties.every(([, key, value]) => file.appProperties?.[key] === value)).map(expose) });
        }
        const file = files.get(url.pathname.split('/').at(-1));
        if (!file) return route.fulfill({ status: 404, headers });
        if (method === 'PATCH') {
          Object.assign(file, request.postDataJSON());
          if (url.searchParams.has('addParents')) file.parents = [url.searchParams.get('addParents')];
          file.version = String(Number(file.version) + 1);
        }
        if (url.searchParams.get('alt') === 'media') return route.fulfill({ body: file.bytes, headers });
        return json(expose(file));
      });
      await page.goto('http://localhost:57189/mindmap.html');
      await page.waitForFunction(() => initComplete);
    }
    const manager = page => page.getByRole('dialog', { name: 'My maps' });
    const button = (page, name) => manager(page).getByRole('button', { name, exact: true });
    async function openLibrary(page) {
      await page.locator('#tbBack').click();
      await manager(page).waitFor();
      await page.waitForFunction(() => !document.getElementById('mapLibrary').hasAttribute('aria-busy'));
    }
    async function connect(page) {
      await button(page, 'Google Drive').click();
      await button(page, 'Connect Google Drive').click();
      await button(page, 'Sync now').waitFor();
    }
    const id = page => page.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content).documentId);
    const liveVersions = id => [...files.values()].filter(file => !file.trashed && file.appProperties?.mindNoteDocument === id &&
      file.parents?.some(parent => files.get(parent)?.appProperties?.mindNoteStore === 'jmm'));
    const setOnline = (page, value) => page.evaluate(online =>
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: online }), value);
    async function startMapEdit(page, content, nodeId) {
      await page.evaluate(id => {
        const note = id === undefined ? nodes[0] : nodes.find(node => node.id === id);
        note.setRolled(false, { animate: false });
        openTiptapEditor(note, 'body');
      }, nodeId);
      await page.locator('.ProseMirror[contenteditable="true"]').fill(content);
    }
    async function editMap(page, content) {
      await startMapEdit(page, content);
      await page.locator('#tbDone').click();
    }
    async function assertReflowed(page) {
      const geometry = await page.evaluate(() => {
        const measure = () => ({
          cards: nodes.map(node => [node.id, node.x, node.y, layoutNodeWidth(node), nodeH(node)]),
          lanes: [...edgesSvg.querySelectorAll('.matrix-lane')].map(lane => {
            const { x, y, width, height } = lane.getBBox();
            return [x, y, width, height];
          }),
          clouds: [...document.querySelectorAll('#clouds > path')].map(outline => outline.getAttribute('d'))
        });
        const received = measure();
        layoutHierarchical(nodes[0]);
        return { received, reflowed: measure() };
      });
      assert.equal(geometry.received.lanes.length, 2);
      assert.deepEqual(geometry.received, geometry.reflowed);
    }
    try {
      await openDevice(first);
      await openDevice(second);
      await openLibrary(first);
      await button(first, 'New map').click();
      await manager(first).getByLabel('Map name').fill('Research board');
      await button(first, 'Create').click();
      await manager(first).waitFor({ state: 'hidden' });
      const originalId = await id(first);
      await first.evaluate(() => {
        const map = JSON.parse(MindMap.prepareJmmSave().content);
        const root = map.nodes[0];
        root.branchLayout = 'matrix';
        root.cloud = { shape: 'rect' };
        map.nodes.push(
          { id: 8801, titleHtml: 'Inbox', parentId: root.id },
          { id: 8802, titleHtml: 'Done', parentId: root.id },
          { id: 8803, titleHtml: 'Move this wider research task', parentId: 8801, checkEnabled: true, dueDate: '2030-01-01' },
          { id: 8804, titleHtml: 'Keep in Inbox', parentId: 8801, bodyHtml: '<p>Original card notes</p>' },
          { id: 8805, titleHtml: 'First completed task', parentId: 8802 });
        loadJsonData(map);
      });
      await openLibrary(first);
      await button(first, 'Google Drive').click();
      await button(first, 'Connect Google Drive').click();
      await manager(first).getByText('Enable the Google Drive API in the MindNote Google Cloud project, then reconnect Google Drive.', { exact: true }).waitFor();
      apiEnabled = true;
      await button(first, 'Connect Google Drive').click();
      await button(first, 'Sync now').waitFor();
      await button(first, 'Local').click();
      const viewport = first.viewportSize();
      await first.setViewportSize({ width: 390, height: 760 });
      const libraryCard = manager(first).locator('.map-library-card').filter({ hasText: 'Research board' });
      const transfer = libraryCard.getByRole('button', { name: 'Transfer Research board', exact: true });
      const details = libraryCard.getByRole('button', { name: 'Details for Research board', exact: true });
      const headingBounds = await libraryCard.locator('.map-library-open').boundingBox();
      const transferBounds = await transfer.boundingBox();
      const detailsBounds = await details.boundingBox();
      assert.ok(transferBounds.y >= headingBounds.y + headingBounds.height);
      assert.ok(detailsBounds.y >= headingBounds.y + headingBounds.height);
      assert.equal(transferBounds.y, detailsBounds.y);
      assert.equal(await transfer.getAttribute('aria-expanded'), 'false');
      await transfer.press('Enter');
      assert.equal(await transfer.getAttribute('aria-expanded'), 'true');
      await button(first, 'Move to Google Drive').click();
      await manager(first).locator('.map-library-open').filter({ hasText: 'Research board' }).waitFor();
      await first.setViewportSize(viewport);
      await button(first, 'Close').click();
      await openLibrary(second);
      await connect(second);
      await manager(second).locator('.map-library-open').filter({ hasText: 'Research board' }).click();
      await manager(second).waitFor({ state: 'hidden' });
      assert.equal(await id(second), originalId);
      await setOnline(first, true);
      await setOnline(second, true);
      await second.evaluate(() => {
        const card = nodes.find(node => node.id === 8803);
        const parent = nodes.find(node => node.id === 8802);
        applyDropAction('move', card, { type: 'matrix', parent, insertAt: 0, point: { x: 0, y: 0 } });
      });
      await editMap(second, 'Change from the second device');
      await first.waitForFunction(() => nodes[0].bodyHtml.includes('Change from the second device')
        && nodes.find(node => node.id === 8803).parent.id === 8802, null, { timeout: 14000 });
      assert.equal(await manager(first).isVisible(), false);
      assert.deepEqual(await first.evaluate(() => {
        const task = id => nodes.find(node => node.id === id);
        return [task(8803).y === task(8804).y, task(8805).y > task(8803).y, task(8802).children.map(node => node.id)];
      }), [true, true, [8803, 8805]]);
      await assertReflowed(first);
      await startMapEdit(first, 'Record the second measurement', 8804);
      const [predecessor] = liveVersions(originalId);
      assert.ok(predecessor);
      await second.evaluate(() => {
        const bounds = nodeMapBounds();
        restoreJmmViewport({ zoom: .8, originX: 0, originY: 0,
          centerX: (bounds.minX + bounds.maxX) / 2, centerY: (bounds.minY + bounds.maxY) / 2 });
      });
      await second.waitForFunction(() => !nodes.some(node =>
        node.el.isConnected && node.el.getAnimations().some(animation => animation.playState === 'running')));
      const card = second.locator('.titlebar > .title').getByText('First completed task', { exact: true });
      const lane = second.locator('[data-matrix-column="8801"]');
      const start = await card.boundingBox();
      const target = await lane.boundingBox();
      const published = second.waitForResponse(response => response.ok() && response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname === '/drive/v3/files/' + predecessor.id);
      await second.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
      await second.mouse.down();
      await second.mouse.move(target.x + target.width / 2, target.y + target.height * .7, { steps: 9 });
      assert.equal(await second.locator('.matrix-drop-marker').count(), 1);
      await second.mouse.up();
      await published;
      const shared = liveVersions(originalId);
      assert.equal(shared.length, 1);
      const remoteCards = await second.evaluate(bytes => {
        const files = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(files['map.json']));
        return [map.nodes.find(node => node.id === 8805).parentId, map.nodes.find(node => node.id === 8804).bodyHtml];
      }, [...shared[0].bytes]);
      assert.deepEqual(remoteCards, [8801, '<p>Original card notes</p>']);
      assert.equal(await first.locator('.ProseMirror[contenteditable="true"]').textContent(), 'Record the second measurement');
      assert.equal(await first.evaluate(() => nodes.find(node => node.id === 8805).parent.id), 8802);
      const mergedPublished = first.waitForResponse(response => response.ok() && response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname === '/drive/v3/files/' + shared[0].id);
      await first.locator('#tbDone').click();
      await first.getByText('Local and Drive edits were merged.', { exact: true }).waitFor();
      await mergedPublished;
      await second.waitForFunction(() => nodes.find(node => node.id === 8804).bodyHtml.includes('Record the second measurement'));
      for (const page of [first, second]) {
        assert.deepEqual(await page.evaluate(() => [
          nodes.find(node => node.id === 8805).parent.id, nodes.find(node => node.id === 8804).bodyHtml
        ]), [8801, '<p>Record the second measurement</p>']);
        assert.equal(await id(page), originalId);
        await assertReflowed(page);
      }
      await openLibrary(first);
      await button(first, 'Local').click();
      assert.equal(await manager(first).locator('.map-library-open').filter({ hasText: 'Research board (local edits)' }).count(), 0);
      await button(first, 'Close').click();
      await startMapEdit(first, 'First device measurement', 8804);
      const [common] = liveVersions(originalId);
      const competingText = second.waitForResponse(response => response.ok() && response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname === '/drive/v3/files/' + common.id);
      await startMapEdit(second, 'Second device measurement', 8804);
      await second.locator('#tbDone').click();
      await competingText;
      await first.locator('#tbDone').click();
      await first.getByText('Drive update loaded. Your edits were kept in Local.', { exact: true }).waitFor();
      assert.equal(await first.evaluate(() => nodes.find(node => node.id === 8804).bodyHtml), '<p>Second device measurement</p>');
      await first.evaluate(() => {
        const task = nodes.find(node => node.id === 8804);
        Object.assign(task, { checkEnabled: false, checkProgress: true, checkSummary: true });
        showNodeSettings(task);
      });
      const taskProperties = first.getByRole('dialog', { name: 'Node properties' });
      await taskProperties.getByRole('tab', { name: 'Tasks' }).click();
      await taskProperties.getByText('Enable checkbox', { exact: true }).click();
      assert.equal(await taskProperties.getByRole('checkbox', { name: 'Enable checkbox' }).isChecked(), true);
      assert.equal(await taskProperties.getByRole('checkbox', { name: 'Show as progress bar' }).isChecked(), false);
      await taskProperties.getByRole('button', { name: 'Apply', exact: true }).click();
      const activeCheckbox = page => page.waitForFunction(() => {
        const task = nodes.find(node => node.id === 8804);
        return task.checkEnabled && !task.checkProgress && !task.checkSummary &&
          task.el.querySelector(':scope > .titlebar > .chk').getClientRects().length > 0;
      });
      await activeCheckbox(first);
      await activeCheckbox(second);
      await setOnline(first, false);
      await setOnline(second, false);
      await openLibrary(first);
      await button(first, 'Local').click();
      await manager(first).locator('.map-library-open').filter({ hasText: 'Research board (local edits)' }).click();
      await manager(first).waitFor({ state: 'hidden' });
      const recoveryId = await id(first);
      assert.notEqual(recoveryId, originalId);
      await first.reload();
      await first.waitForFunction(() => nodes.some(node => node.id === 8804 && node.bodyHtml.includes('First device measurement')));
      assert.equal(await id(first), recoveryId);
      assert.equal(await first.evaluate(() => nodes.find(node => node.id === 8805).parent.id), 8801);

      // Simulate a pair of Drive uploads that both landed before either
      // device saw the other's revision.
      const [forkBase] = liveVersions(originalId);
      const forks = await second.evaluate(bytes => {
        const files = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(files['map.json']));
        return [[8804, 'One device edited this card'], [8805, 'The other device edited this card']].map(([id, text]) => {
          const fork = structuredClone(map);
          fork.nodes.find(node => node.id === id).bodyHtml = '<p>' + text + '</p>';
          return [...fflate.zipSync({ ...files, 'map.json': fflate.strToU8(JSON.stringify(fork)) })];
        });
      }, [...forkBase.bytes]);
      const otherFolder = addFile({ name: 'MindNote Maps', mimeType: 'application/vnd.google-apps.folder',
        appProperties: { mindNoteStore: 'jmm' } });
      forks.forEach((fork, index) => addFile({ name: forkBase.name, parents: index === 0 ? forkBase.parents : [otherFolder.id],
        appProperties: { mindNoteDocument: originalId, previousRevision: forkBase.id } }, Buffer.from(fork)));
      forkBase.trashed = true;
      await openLibrary(first);
      await connect(first);
      const reconciled = liveVersions(originalId);
      assert.equal(reconciled.length, 1);
      assert.ok(reconciled[0].appProperties.mergedRevision);
      const forkEdits = await first.evaluate(bytes => {
        const files = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(files['map.json']));
        return [8804, 8805].map(id => map.nodes.find(node => node.id === id).bodyHtml);
      }, [...reconciled[0].bytes]);
      assert.deepEqual(forkEdits, ['<p>One device edited this card</p>', '<p>The other device edited this card</p>']);

      const head = reconciled[0];
      const competing = await first.evaluate(bytes => {
        const archive = fflate.unzipSync(Uint8Array.from(bytes));
        const base = JSON.parse(fflate.strFromU8(archive['map.json']));
        const changes = [
          map => { map.nodes.find(node => node.id === 8804).titleHtml = 'Title edited on Android A'; },
          map => { map.nodes.find(node => node.id === 8804).bodyHtml = '<p>Body edited on Web</p>'; },
          map => { map.nodes.find(node => node.id === 8805).parentId = 8802; }
        ];
        return changes.map(change => {
          const map = structuredClone(base);
          change(map);
          return [...fflate.zipSync({ ...archive, 'map.json': fflate.strToU8(JSON.stringify(map)) })];
        });
      }, [...head.bytes]);
      const [androidA, web, androidB] = competing.map(bytes => addFile({ name: head.name, parents: head.parents,
        appProperties: { mindNoteDocument: originalId, previousRevision: head.id } }, Buffer.from(bytes)));
      head.trashed = true; // Older releases retired revisions to Trash.
      const intermediate = addFile({ name: web.name, parents: web.parents,
        appProperties: { mindNoteDocument: originalId, previousRevision: web.id }, trashed: true }, files.get(web.id).bytes);
      const webNewer = addFile({ name: web.name, parents: web.parents,
        appProperties: { mindNoteDocument: originalId, previousRevision: intermediate.id } }, files.get(web.id).bytes);
      // The intermediate Web revision is in Trash. The older Web revision still
      // appears in the store but must not be treated as a competing head.
      await openDevice(third);
      await openLibrary(third);
      await connect(third);
      const mergedMap = page => page.waitForFunction(() => {
        const card = nodes.find(node => node.id === 8804);
        return card?.titleHtml.includes('Title edited on Android A') && card.bodyHtml.includes('Body edited on Web')
          && nodes.find(node => node.id === 8805)?.parent.id === 8802;
      });
      await manager(third).locator('.map-library-open').getByText('Research board', { exact: true }).click();
      await mergedMap(third);
      await openLibrary(second);
      await button(second, 'Google Drive').click();
      await button(second, 'Sync now').click();
      await mergedMap(second);
      await button(second, 'Close').click();
      for (const fork of [androidA, androidB, webNewer]) {
        assert.equal(files.get(fork.id).trashed, undefined);
        const [parent] = files.get(fork.id).parents;
        assert.equal(files.get(parent).appProperties.mindNoteHistory, 'jmm');
      }

      await button(first, 'Revision history for Research board').click();
      const history = manager(first).locator('#mapLibraryHistory');
      await history.getByRole('heading', { name: 'Revision history for Research board' }).waitFor();
      await history.getByText(/Current shared version/).waitFor();
      const archived = history.getByRole('listitem').filter({ hasText: 'Previous version in Drive Trash' }).nth(1);
      const beforeRecovery = liveVersions(originalId).map(file => file.id);
      await archived.getByRole('button', { name: 'Recover as local copy' }).click();
      await manager(first).getByText('Recovered a copy in Local.', { exact: true }).waitFor();
      assert.deepEqual(liveVersions(originalId).map(file => file.id), beforeRecovery);
      await button(first, 'Close history').click();
      await button(first, 'Local').click();
      await manager(first).locator('.map-library-open').filter({ hasText: 'Research board (recovered ' }).click();
      await first.waitForFunction(() => nodes.find(node => node.id === 8804)?.bodyHtml.includes('One device edited this card'));
      assert.notEqual(await id(first), originalId);
      await openLibrary(first);
      await button(first, 'Google Drive').click();
      await button(first, 'Sync now').click();
      await first.waitForFunction(() => !document.getElementById('mapLibrary').hasAttribute('aria-busy'));
      const mergedHead = liveVersions(originalId).at(-1);
      const conflicting = await third.evaluate(bytes => {
        const archive = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(archive['map.json']));
        return ['First conflicting body', 'Second conflicting body'].map(text => {
          map.nodes.find(node => node.id === 8804).bodyHtml = `<p>${text}</p>`;
          return [...fflate.zipSync({ ...archive, 'map.json': fflate.strToU8(JSON.stringify(map)) })];
        });
      }, [...mergedHead.bytes]);
      const conflictingFiles = conflicting.map(bytes => addFile({ name: mergedHead.name, parents: mergedHead.parents,
        appProperties: { mindNoteDocument: originalId, previousRevision: mergedHead.id } }, Buffer.from(bytes)));
      await openLibrary(third);
      await button(third, 'Google Drive').click();
      await button(third, 'Sync now').click();
      await manager(third).getByText(/Some edits conflict in Google Drive/).waitFor();
      await mergedMap(third);
      await button(third, 'Revision history for Research board').click();
      const competingRows = manager(third).locator('#mapLibraryHistory').getByText(/Competing version/);
      await competingRows.first().waitFor();
      assert.equal(await competingRows.count(), 2);
      assert.ok(conflictingFiles.every(file => !files.get(file.id).trashed));
      conflictingFiles.forEach(file => files.delete(file.id));
      await button(third, 'Close').click();
      await manager(first).getByLabel('Transfer Research board', { exact: true }).click();
      await button(first, 'Copy to Local').click();
      await manager(first).locator('.map-library-open').filter({ hasText: 'Research board (copy)' }).click();
      await manager(first).waitFor({ state: 'hidden' });
      assert.notEqual(await id(first), originalId);
      await openLibrary(first);
      await button(first, 'Google Drive').click();
      await manager(first).getByLabel('Transfer Research board', { exact: true }).click();
      await button(first, 'Move to Local').click();
      await first.waitForFunction(() => document.querySelector('[data-map-store="local"]').getAttribute('aria-pressed') === 'true')
        .catch(async error => { throw new Error((await first.locator('#mapLibraryStatus').textContent()) || error.message); });
      await manager(first).locator('.map-library-open').getByText('Research board', { exact: true }).waitFor();
      assert.equal(liveVersions(originalId).length, 0);
    } finally {
      await first.close();
      await second.close();
      await third.close();
    }
  });

  test('map library keeps maps, folders, tags and thumbnails across restarts and reimports', async () => {
    const libraryPage = await browser.newPage({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
    libraryPage.setDefaultTimeout(8000);
    const manager = libraryPage.getByRole('dialog', { name: 'My maps' });
    const button = name => manager.getByRole('button', { name, exact: true });
    const openManager = async () => {
      await libraryPage.locator('#tbBack').tap();
      await manager.waitFor();
      await libraryPage.waitForFunction(() => !document.getElementById('mapLibrary').hasAttribute('aria-busy'));
    };
    try {
      await libraryPage.goto(MAP_URL);
      await openManager();
      await button('New folder').tap();
      await manager.getByLabel('Folder name').fill('Projects');
      await button('Create').tap();
      await libraryPage.waitForFunction(() => document.querySelector('#mapLibraryFolder option:checked')?.text === 'Projects');
      await button('New map').tap();
      await manager.getByLabel('Map name').fill('Quarter plan');
      await button('Create').tap();
      await manager.waitFor({ state: 'hidden' });
      await libraryPage.locator('#tbDocName').getByText('Quarter plan', { exact: true }).waitFor();
      const original = await libraryPage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));

      await libraryPage.evaluate(() => {
        nodes[0].setRolled(false, { animate: false });
        openTiptapEditor(nodes[0], 'body');
      });
      await libraryPage.locator('.ProseMirror[contenteditable="true"]').fill('Saved automatically');
      await libraryPage.locator('#tbDone').tap();
      const saved = await libraryPage.evaluate(async id => {
        const db = await new Promise(resolve => {
          const request = indexedDB.open('mindnote-map-library', 1);
          request.onsuccess = () => resolve(request.result);
        });
        try {
          for (let attempt = 0; attempt < 80; attempt++) {
            const archive = await new Promise(resolve => {
              const request = db.transaction('archives').objectStore('archives').get(id);
              request.onsuccess = () => resolve(request.result);
            });
            const file = archive && fflate.unzipSync(archive)['map.json'];
            if (file && JSON.parse(fflate.strFromU8(file)).nodes[0].bodyHtml.includes('Saved automatically')) return true;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          return false;
        } finally { db.close(); }
      }, original.documentId);
      assert.equal(saved, true);

      await libraryPage.reload();
      await libraryPage.locator('#tbDocName').getByText('Quarter plan', { exact: true }).waitFor();
      assert.match(await libraryPage.evaluate(() => nodes[0].bodyHtml), /Saved automatically/);
      await openManager();
      await button('Details for Quarter plan').tap();
      await manager.getByLabel('Tags (comma separated)').fill('Review, Planning, review');
      await button('Save details').tap();
      await manager.getByRole('combobox', { name: 'Tag', exact: true }).selectOption('Review');
      assert.equal(await manager.locator('article').count(), 1);
      assert.match(await manager.locator('article img').getAttribute('src'), /^data:image\/png;base64,/);

      await manager.getByRole('combobox', { name: 'Tag', exact: true }).selectOption('');
      const replacement = { ...original, nodes: [{ ...original.nodes[0], bodyHtml: '<p>Imported revision</p>' }] };
      const chooser = libraryPage.waitForEvent('filechooser');
      await button('Import JMM').tap();
      const confirming = libraryPage.waitForEvent('dialog');
      await (await chooser).setFiles({
        name: 'Updated.jmm', mimeType: 'application/vnd.mindmap.jmm', buffer: Buffer.from(JSON.stringify(replacement))
      });
      const confirm = await confirming;
      assert.match(confirm.message(), /Quarter plan/);
      await confirm.accept();
      await manager.waitFor({ state: 'hidden' });
      assert.match(await libraryPage.evaluate(() => nodes[0].bodyHtml), /Imported revision/);
      assert.equal(await libraryPage.evaluate(() => nodes[0].rolledUp), false);
      await openManager();
      assert.match(await manager.locator('article').filter({ hasText: 'Quarter plan' }).textContent(), /Projects.*Review/);
      await manager.getByRole('button', { name: 'Demo', exact: true }).tap();
      await libraryPage.locator('#tbDocName').getByText('Demo', { exact: true }).waitFor();
      await openManager();
      await manager.locator('article').filter({ hasText: 'Quarter plan' }).locator('.map-library-open').tap();
      await manager.waitFor({ state: 'hidden' });
      assert.match(await libraryPage.evaluate(() => nodes[0].bodyHtml), /Imported revision/);
      assert.equal(await libraryPage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content).documentId), original.documentId);
    } finally { await libraryPage.close(); }
  });

  test('toolbar Left arrow slides the map library in from the left on touch', async () => {
    const mapPage = await browser.newPage({
      viewport: { width: 412, height: 915 },
      isMobile: true,
      hasTouch: true,
      reducedMotion: 'no-preference'
    });
    mapPage.setDefaultTimeout(5000);
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.evaluate(() => loadJsonData({
        schemaVersion: 2,
        name: 'Picker check',
        nodes: [{ id: 4100, titleHtml: 'Picker check', bodyHtml: '<p>Tap this preview</p>', rolledUp: false }]
      }));
      const back = mapPage.locator('#tbBack');
      const preview = mapPage.locator('.live-preview .ProseMirror');
      const drawer = mapPage.getByRole('dialog', { name: 'My maps' });
      assert.equal(await mapPage.locator('#mainBar').getByRole('button', { name: 'Export JMM', exact: true }).count(), 0);
      await preview.tap();
      assert.equal(await preview.getAttribute('contenteditable'), 'false');
      const viewport = await mapPage.evaluate(() => readJmmViewport());
      await mapPage.evaluate(() => {
        const drawer = document.getElementById('mapLibrary');
        drawer.addEventListener('transitionrun', event => {
          if (event.propertyName === 'transform' && drawer.open) drawer.dataset.slidingIn = 'true';
        });
      });

      const chooseJmm = async () => {
        const chooser = mapPage.waitForEvent('filechooser');
        await back.tap();
        await drawer.waitFor();
        await mapPage.getByRole('button', { name: 'Import JMM' }).tap();
        const opened = await chooser;
        assert.match(await opened.element().getAttribute('accept'), /\.jmm/);
        await opened.setFiles([]);
        await mapPage.getByRole('button', { name: 'Close', exact: true }).tap();
        await drawer.waitFor({ state: 'hidden' });
      };
      await chooseJmm();
      await back.tap();
      await mapPage.waitForFunction(() => {
        const drawer = document.getElementById('mapLibrary');
        return drawer.open && drawer.dataset.slidingIn && Math.abs(drawer.getBoundingClientRect().left) < 0.1;
      });
      const bounds = await drawer.boundingBox();
      assert.equal(bounds.y, 0);
      assert.equal(bounds.height, 915);
      assert.ok(bounds.width < 412);
      await mapPage.touchscreen.tap(404, 160);
      await drawer.waitFor({ state: 'hidden' });
      assert.deepEqual(await mapPage.evaluate(() => readJmmViewport()), viewport);

      await back.tap();
      await drawer.waitFor();
      await mapPage.waitForFunction(() => !document.getElementById('mapLibrary').hasAttribute('aria-busy'));
      await mapPage.keyboard.press('Escape');
      await drawer.waitFor({ state: 'hidden' });

      let unexpectedPicker = false;
      const recordPicker = () => { unexpectedPicker = true; };
      mapPage.on('filechooser', recordPicker);
      await mapPage.evaluate(() => openTiptapEditor(nodes[0], 'body'));
      await back.tap();
      await mapPage.waitForFunction(() => !tiptapEditor && !editingNode);
      assert.equal(unexpectedPicker, false);

      await mapPage.evaluate(() => select(nodes[0]));
      await mapPage.getByRole('button', { name: 'Maximize', exact: true }).tap();
      await mapPage.locator('#maxOverlay.open').waitFor();
      await back.tap();
      await mapPage.waitForFunction(() => !editorMaximized && !editingNode);
      assert.equal(unexpectedPicker, false);

      await mapPage.evaluate(() => MindMap.setMode('annotate'));
      await back.tap();
      await mapPage.waitForFunction(() => mode === 'select');
      assert.equal(unexpectedPicker, false);
      mapPage.off('filechooser', recordPicker);
      await chooseJmm();
    } finally {
      await mapPage.close();
    }
  });

  test('Android system Back opens the native picker from the main map', async () => {
    const preview = await browser.newPage({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.route(MAP_URL, async route => {
        const response = await route.fetch();
        const html = (await response.text())
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace("location.href = 'mindnote:open-jmm';", 'window.pickerRequests = (window.pickerRequests || 0) + 1;')
          .replace("location.href = 'mindnote:map-library';",
            'queueMicrotask(() => MindMap.finishNativeMapLibraryRequest({ maps: [], folders: [] }));');
        await route.fulfill({ response, body: html });
      });
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        MindMap.enableNativeMapLibrary(null);
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 4120, titleHtml: 'Android Back', bodyHtml: '<p>Note</p>', rolledUp: false }
        ] });
      });
      // Match the click injected by MainActivity when Android dispatches Back.
      const pressSystemBack = () => preview.evaluate(() => document.getElementById('tbBack').click());
      const drawer = preview.getByRole('dialog', { name: 'My maps' });
      await preview.locator('#tbBack').tap();
      await drawer.waitFor();
      await pressSystemBack();
      await drawer.waitFor({ state: 'hidden' });
      assert.equal(await preview.evaluate(() => window.pickerRequests || 0), 0);

      await preview.evaluate(() => openTiptapEditor(nodes[0], 'body'));
      await pressSystemBack();
      await preview.waitForFunction(() => !tiptapEditor && !editingNode);
      assert.equal(await preview.evaluate(() => window.pickerRequests || 0), 0);

      await pressSystemBack();
      assert.equal(await preview.evaluate(() => window.pickerRequests), 1);
      assert.equal(await drawer.isVisible(), false);
    } finally { await preview.close(); }
  });

  test('JMM import keeps rich text, formulas and ink while removing active markup', async () => {
    const imported = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    imported.setDefaultTimeout(5000);
    try {
      await imported.goto(MAP_URL);
      const data = {
        name: 'Imported notes',
        mapInk: [{ points: [{ x: 10, y: 12 }, { x: 20, y: 22 }], style: { color: '#333' } }],
        nodes: [
          {
            id: 101, name: 'base', titleHtml: '<strong onclick="discard">Imported root</strong>',
            rolledUp: false,
            bodyHtml: '<svg class="body-ink" width="100" height="90"><polyline points="10,10 20,20" stroke="#123456" stroke-width="3" stroke-opacity="0.4" data-tool="hi"/><foreignObject>Discard</foreignObject></svg>'
              + '<p style="color:red;position:fixed"><em>Styled note</em> <a href="https://example.com">Public link</a> <a href="data:text/plain,discard">Unsupported link</a> [[base|Map link]]</p>'
              + '<p><span class="formula-value" data-formula="=SUM(1,3)" data-formula-value="99">99</span></p>'
              + '<table><tr><td data-formula="=SUM(2,3)" style="width:120px">5</td></tr></table>'
          },
          { id: 102, parentId: 101, text: '=IF(SUM(1,3)>3, "yes", "no")' }
        ]
      };
      const picker = imported.waitForEvent('filechooser');
      await imported.locator('#tbBack').click();
      await imported.getByRole('button', { name: 'Import JMM' }).click();
      await (await picker).setFiles({
        name: 'notes.jmm', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data))
      });
      const root = imported.locator('.node').filter({ hasText: 'Imported root' });
      const title = root.locator('.title strong');
      await title.waitFor();
      if (await title.getAttribute('onclick') !== null) throw new Error('import kept an event handler');
      const body = root.locator('.body-content');
      if (await body.locator('em').innerText() !== 'Styled note') throw new Error('formatting was lost');
      const styled = await body.locator('p').first().evaluate(p => [p.style.color, p.style.position]);
      if (styled[0] !== 'red' || styled[1]) throw new Error('unexpected imported style: ' + styled.join(','));
      const link = body.getByRole('link', { name: 'Public link' });
      if (await link.getAttribute('href') !== 'https://example.com') throw new Error('safe link was lost');
      if (await body.getByText('Unsupported link').getAttribute('href') !== null) throw new Error('unsupported URL was kept');
      if (await body.locator('foreignObject').count()) throw new Error('non-ink SVG content was kept');
      if (await body.locator('.wiki-link').innerText() !== 'Map link') throw new Error('wiki link was lost');
      if (await body.locator('.formula-value').first().innerText() !== '4') throw new Error('stale formula value was kept');
      if (await body.locator('td').getAttribute('data-formula') !== '=SUM(2,3)') throw new Error('table formula was lost');
      if (await imported.locator('.node .title').nth(1).innerText() !== 'yes') throw new Error('title formula was lost');
      if (await imported.locator('#mapInkLayer polyline').count() !== 1) throw new Error('map ink was lost');

      const strokes = await imported.evaluate(() => {
        const n = nodes[0];
        openTiptapEditor(n, 'body');
        const ink = loadInk(n);
        closeTiptapEditor();
        const saved = document.createElement('template');
        saved.innerHTML = n.bodyHtml;
        return { before: ink[0]?.pts, saved: saved.content.querySelectorAll('svg.body-ink polyline').length };
      });
      if (String(strokes.before) !== '10,10,20,20' || strokes.saved !== 1) throw new Error('ink changed during editing');
    } finally {
      await imported.close();
    }
  });

  test('invalid JMM leaves the open map intact', async () => {
    const imported = await browser.newPage();
    try {
      await imported.goto(MAP_URL);
      const result = await imported.evaluate(() => {
        const before = nodes.slice();
        let rejected = false;
        try {
          loadJsonData({ schemaVersion: 2, nodes: [{ id: 1, parent: 2 }, { id: 2, parent: 1 }] });
        } catch {
          rejected = true;
        }
        return rejected && before.length === nodes.length && before.every((node, i) => node === nodes[i]);
      });
      if (!result) throw new Error('rejected import changed the open map');
    } finally {
      await imported.close();
    }
  });

  test('Save JMM shares content and restores per-client layout by document UUID', async () => {
    const localClient = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const source = await localClient.newPage();
    const reopened = await localClient.newPage();
    const otherClient = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    source.setDefaultTimeout(5000);
    reopened.setDefaultTimeout(5000);
    otherClient.setDefaultTimeout(5000);
    try {
      await source.goto(MAP_URL);
      const outline = await source.evaluate(() => {
        loadJsonData({
          schemaVersion: 2,
          name: 'Research notes',
          background: { color: '#e0f2f1', pattern: 'radial-gradient(circle, #ccc 1px, transparent 1px)' },
          nodes: [
            {
              id: 301, titleHtml: '<strong>Research</strong>', type: 'board',
              x: 0, y: 0, boardW: 185.5, boardH: 92
            },
            { id: 740, parentId: 301, titleHtml: '=SUM(2,3)', x: 386.25, y: 227 },
            {
              id: 510, parentId: 301, titleHtml: '<strong>Notebook</strong>', rolledUp: false,
              x: 245, y: 380.5, bodyW: 254, bodyH: 120,
              background: { type: 'both', color: '#e3f2fd', pattern: 'linear-gradient(90deg, #ccc, transparent)' },
              bodyHtml: '<svg class="body-ink" width="100" height="90"><polyline points="10,10 20,20" stroke="#123456" stroke-width="3" stroke-opacity="0.4" data-tool="hi"/></svg><p><em>Existing note</em></p>'
            },
            { id: 990, parentId: 510, titleHtml: 'Nested canvas', x: 22.5, y: 48, bodyType: 'canvas', inBody: true, isNestedMapRoot: true }
          ]
        });
        const board = nodes.find(n => n.id === 301);
        const stroke = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        stroke._pts = [[10, 1], [20, 5], [30, 6]];
        stroke._widths = [0.2, 0.8, 0.4];
        stroke.dataset.anchor = board.id;
        stroke.dataset.color = '#663399';
        stroke.dataset.baseWidth = 4;
        stroke.setAttribute('stroke-opacity', '0.4');
        ensureLayer(board).appendChild(stroke);
        updateStroke(stroke);
        MindMap.addMapStroke([{ x: 4, y: 6 }, { x: 9, y: 11 }], { color: '#123456', width: 2, opacity: 0.5 });

        openTiptapEditor(nodes.find(n => n.id === 510), 'body');
        tiptapEditor.commands.insertContent('<p><strong>Pending edit</strong> <span class="formula-editing" data-formula="=SUM(1,1)">=SUM(2,3)</span></p>');
        return stroke.getAttribute('points');
      });

      const download = await downloadMapArchive(source);
      assert.equal(download.suggestedFilename(), 'Research notes.jmm');
      const bytes = await readFile(await download.path());
      assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 3, 4]);
      const saved = await source.evaluate(bytes => {
        const entries = fflate.unzipSync(Uint8Array.from(bytes));
        return JSON.parse(fflate.strFromU8(entries['map.json']));
      }, [...bytes]);
      const idAndParent = [[301, null], [740, 301], [510, 301], [990, 510]];
      const positions = [[0, 0], [386.25, 227], [245, 380.5], [22.5, 48]];
      const boardSize = [185.5, 92];
      assert.deepEqual(saved.nodes.map(n => [n.id, n.parentId]), idAndParent);
      assert.match(saved.documentId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      for (const node of saved.nodes) {
        for (const key of ['x', 'y', 'rolledUp', 'folded', 'side', 'layoutMode', 'bodyW', 'bodyH', 'boardW', 'boardH', 'currentPage']) {
          assert.ok(!(key in node), `shared node ${node.id} includes local layout key ${key}`);
        }
      }
      assert.equal(saved.background.color, '#e0f2f1');
      assert.equal(saved.nodes[2].background.color, '#e3f2fd');
      assert.equal(saved.nodes[2].bodyHtml.match(/class="body-ink"/g).length, 1);
      assert.match(saved.nodes[2].bodyHtml, /<strong>Pending edit<\/strong>/);
      assert.match(saved.nodes[2].bodyHtml, /data-formula="=SUM\(2,3\)"/);
      assert.deepEqual(saved.nodes[0].boardInk[0].pressure, [0.2, 0.8, 0.4]);

      await reopened.goto(MAP_URL);
      const picker = reopened.waitForEvent('filechooser');
      await reopened.locator('#tbBack').click();
      await reopened.getByRole('button', { name: 'Import JMM' }).click();
      await (await picker).setFiles({
        name: download.suggestedFilename(),
        mimeType: 'application/vnd.mindmap.jmm',
        buffer: bytes
      });
      await reopened.locator('.node .title').getByText('Notebook', { exact: true }).waitFor();
      const restored = await reopened.evaluate(() => {
        const board = nodes.find(n => n.id === 301);
        const formula = nodes.find(n => n.id === 740);
        const note = nodes.find(n => n.id === 510);
        const nested = nodes.find(n => n.id === 990);
        return {
          idAndParent: nodes.map(n => [n.id, n.parent?.id ?? null]),
          positions: nodes.map(n => [n.x, n.y]),
          boardSize: [board.boardW, board.boardH],
          noteLayout: [note.rolledUp, note.bodyW, note.bodyH],
          titleFormula: formula.titleHtml,
          titleValue: formula.el.querySelector('.title').textContent,
          richTitle: note.el.querySelector('.title strong').textContent,
          richBody: note.el.querySelector('.body-content strong').textContent,
          inlineValue: note.el.querySelector('.formula-value').textContent,
          noteInk: note.el.querySelector('svg.body-ink polyline').getAttribute('points'),
          boardOutline: board.layer.querySelector('polyline').getAttribute('points'),
          mapInk: document.querySelector('#mapInkLayer polyline').getAttribute('points'),
          nested: nested.el.closest('.body-canvas')?.closest('.node') === note.el,
          nextId: createNode('Fresh node', 100, 100, board).id
        };
      });
      assert.deepEqual(restored.idAndParent, idAndParent);
      assert.deepEqual(restored.positions, positions);
      assert.deepEqual(restored.boardSize, boardSize);
      assert.deepEqual(restored.noteLayout, [false, 254, 120]);
      assert.equal(restored.richTitle, 'Notebook');
      assert.equal(restored.richBody, 'Pending edit');
      assert.equal(restored.titleFormula, '=SUM(2,3)');
      assert.equal(restored.titleValue, '5');
      assert.equal(restored.inlineValue, '5');
      assert.equal(restored.noteInk, '10,10 20,20');
      assert.equal(restored.boardOutline, outline);
      assert.equal(restored.mapInk, '4,6 9,11');
      assert.equal(restored.nested, true);
      assert.ok(restored.nextId > 990);

      await otherClient.goto(MAP_URL);
      const otherPicker = otherClient.waitForEvent('filechooser');
      await otherClient.locator('#tbBack').tap();
      await otherClient.getByRole('button', { name: 'Import JMM' }).tap();
      await (await otherPicker).setFiles({
        name: 'Shared research.jmm', mimeType: 'application/vnd.mindmap.jmm', buffer: bytes
      });
      await otherClient.locator('.node .title').getByText('Notebook', { exact: true }).waitFor();
      const otherView = await otherClient.evaluate(() => ({
        positions: nodes.map(n => [n.x, n.y]),
        rolledUp: nodes.find(n => n.id === 510).rolledUp,
        mapBackground: canvas.style.backgroundImage,
        mapBackgroundAttachment: getComputedStyle(canvas).backgroundAttachment,
        bodyBackground: nodes.find(n => n.id === 510).el.querySelector('.body').style.backgroundImage
      }));
      assert.notDeepEqual(otherView.positions, positions);
      assert.equal(otherView.rolledUp, true);
      assert.match(otherView.mapBackground, /radial-gradient/);
      assert.equal(otherView.mapBackgroundAttachment, 'local');
      assert.match(otherView.bodyBackground, /linear-gradient/);
      assert.equal(JSON.parse(await otherClient.evaluate(() => MindMap.prepareJmmSave().content)).documentId, saved.documentId);

      saved.nodes[2].titleHtml = 'Notebook revised elsewhere';
      saved.nodes = saved.nodes.filter(n => n.id !== 740);
      saved.nodes.push({ id: 1020, parentId: 301, titleHtml: 'Added on another client' });
      reopened.once('dialog', dialog => dialog.accept());
      const remotePicker = reopened.waitForEvent('filechooser');
      await reopened.locator('#tbBack').click();
      await reopened.getByRole('button', { name: 'Import JMM' }).click();
      await (await remotePicker).setFiles({
        name: 'Synced copy.jmm', mimeType: 'application/vnd.mindmap.jmm', buffer: Buffer.from(JSON.stringify(saved))
      });
      await reopened.locator('.node .title').getByText('Notebook revised elsewhere', { exact: true }).waitFor();
      const reconciled = await reopened.evaluate(documentId => {
        const board = nodes.find(n => n.id === 301);
        const note = nodes.find(n => n.id === 510);
        const added = nodes.find(n => n.id === 1020);
        const layout = JSON.parse(localStorage.getItem('mindnote-layout-v1:' + documentId)).nodes;
        return {
          board: [board.x, board.y, board.boardW, board.boardH],
          note: [note.x, note.y, note.rolledUp, note.bodyW, note.bodyH],
          added: [added.parent.id, added.x, added.y],
          deleted: Object.hasOwn(layout, '740')
        };
      }, saved.documentId);
      assert.deepEqual(reconciled.board, [0, 0, 185.5, 92]);
      assert.deepEqual(reconciled.note, [245, 380.5, false, 254, 120]);
      assert.equal(reconciled.added[0], 301);
      assert.ok(reconciled.added.slice(1).every(Number.isFinite));
      assert.equal(reconciled.deleted, false);
    } finally {
      await localClient.close();
      await otherClient.close();
    }
  });

  test('sharing a JMM branch resolves outside references and reopens the archive', async () => {
    const preview = await browser.newPage({ viewport: { width: 960, height: 780 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      const sourceId = 'ccde6a10-2db2-4fd4-9324-083a46e6021c';
      const pdf = Buffer.from('%PDF-1.4\n% Branch export fixture\n%%EOF');
      const input = {
        schemaVersion: 2, documentId: sourceId, name: 'Owning map',
        nodes: [
          { id: 8700, titleHtml: 'Owning root' },
          { id: 8701, parentId: 8700, titleHtml: '<strong>Share branch</strong>',
            bodyHtml: '<p>Read <a href="#node-8711" data-node-id="8711">source note</a> and [[omit|omitted note]].</p>' },
          { id: 8702, parentId: 8701, titleHtml: 'PDF projection', shadowSourceId: 8710, bodyType: 'attachment',
            bodyHtml: '<p>Source text</p>' },
          { id: 8703, parentId: 8701, titleHtml: '=SUM($@outside,2)', crossEdges: [{ to: 8702, appearance: { label: 'Internal edge' } }] },
          { id: 8704, parentId: 8701, titleHtml: 'Omitted projection', shadowSourceId: 8712, bodyHtml: '<p>Outside content</p>' },
          { id: 8710, parentId: 8700, titleHtml: 'Project PDF', bodyType: 'attachment',
            attachment: { name: 'Project.pdf', mimeType: 'application/pdf', content: pdf.toString('base64') } },
          { id: 8711, parentId: 8700, titleHtml: '42', name: '@outside', bodyHtml: '<p>Owning note content</p>' },
          { id: 8712, parentId: 8700, titleHtml: 'Omit this content', name: 'omit', bodyHtml: '<p>Do not include me</p>' }
        ]
      };
      const importFile = async (name, buffer) => {
        const picker = preview.waitForEvent('filechooser');
        await preview.locator('#tbBack').click();
        await preview.getByRole('button', { name: 'Import JMM', exact: true }).click();
        await (await picker).setFiles({ name, buffer, mimeType: 'application/vnd.mindmap.jmm' });
        await preview.getByRole('dialog', { name: 'My maps' }).waitFor({ state: 'hidden' });
      };
      await importFile('Owning map.jmm', Buffer.from(JSON.stringify(input)));
      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 8701)));
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.getByRole('button', { name: 'Share', exact: true }).click();
      await preview.getByRole('button', { name: 'JMM archive', exact: true }).click();
      const dialog = preview.getByRole('dialog', { name: 'Export JMM archive' });
      const save = dialog.getByRole('button', { name: 'Save JMM', exact: true });
      assert.equal(await save.isDisabled(), true);
      await dialog.getByLabel('Apply to all').selectOption('ignore');
      assert.equal(await dialog.getByLabel('Omit this content', { exact: true }).inputValue(), 'ignore');
      await dialog.getByLabel('Project PDF', { exact: true }).selectOption('copy');
      await dialog.getByLabel('42', { exact: true }).selectOption('link');
      const downloadEvent = preview.waitForEvent('download');
      await save.click();
      const download = await downloadEvent;
      assert.equal(download.suggestedFilename(), 'Share branch.jmm');
      const bytes = await readFile(await download.path());
      const archive = await preview.evaluate(bytes => {
        const files = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(files['map.json']));
        const pdfAsset = Object.keys(map.assets).find(path => map.assets[path] === 'application/pdf');
        return { map, pdf: [...files[pdfAsset]] };
      }, [...bytes]);
      assert.notEqual(archive.map.documentId, sourceId);
      assert.deepEqual(archive.map.nodes.map(node => node.id), [8701, 8702, 8703, 8704, 8710]);
      assert.equal(archive.map.nodes[0].parentId, null);
      assert.equal(archive.map.nodes[1].shadowSourceId, 8710);
      assert.equal(archive.map.nodes[2].crossEdges[0].appearance.label, 'Internal edge');
      assert.equal(archive.map.nodes[3].shadowSourceId, undefined);
      assert.equal(archive.map.nodes[3].externalReferences[0].documentId, undefined);
      assert.doesNotMatch(archive.map.nodes[3].bodyHtml, /Outside content/);
      assert.deepEqual(archive.pdf, [...pdf]);
      assert.equal(await preview.evaluate(() => nodes.length), 8);

      await importFile(download.suggestedFilename(), bytes);
      assert.equal(await preview.evaluate(() => nodes[0].id), 8701);
      assert.equal(await preview.evaluate(() => nodes.find(node => node.id === 8703)._formulaValue), '#REF!');
      assert.deepEqual(await preview.evaluate(() => {
        const shadow = nodes.find(node => node.id === 8702);
        return [shadow._source.attachment.name, shadow._source.attachment.mimeType];
      }), ['Project.pdf', 'application/pdf']);
      await preview.evaluate(() => {
        const root = nodes[0];
        root.setRolled(false, { animate: false });
        selectAndPan(root);
      });
      const link = preview.locator('a[data-jmm-document]').getByText('source note', { exact: true });
      assert.equal(await preview.locator('a[data-jmm-document]').getAttribute('data-jmm-document'), sourceId);
      await link.click();
      await preview.waitForFunction(() => nodes[0].id === 8700 && selected?.id === 8711);
      assert.equal(await preview.evaluate(() => nodes.find(node => node.id === 8710).attachment.name), 'Project.pdf');
    } finally {
      await preview.close();
    }
  });

  test('copying a referenced JMM branch reviews its own outside references', async () => {
    const preview = await browser.newPage({ viewport: { width: 850, height: 690 } });
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Dependencies', nodes: [
          { id: 8730, titleHtml: 'Root' },
          { id: 8731, parentId: 8730, titleHtml: 'Export this', nodeLinkId: 8732 },
          { id: 8732, parentId: 8730, titleHtml: 'First dependency' },
          { id: 8733, parentId: 8732, titleHtml: 'Nested dependency', nodeLinkId: 8734 },
          { id: 8734, parentId: 8730, titleHtml: 'Second dependency', nodeLinkId: 8732 }
        ] });
        MindMap.showJmmExport(nodes[1]);
      });
      const dialog = preview.getByRole('dialog', { name: 'Export JMM archive' });
      const save = dialog.getByRole('button', { name: 'Save JMM', exact: true });
      await dialog.getByLabel('First dependency', { exact: true }).selectOption('copy');
      assert.equal(await save.isDisabled(), true);
      await dialog.getByLabel('Second dependency', { exact: true }).waitFor();
      await dialog.getByLabel('Apply to all').selectOption('copy');
      const download = preview.waitForEvent('download');
      await save.click();
      const bytes = await readFile(await (await download).path());
      const output = await preview.evaluate(bytes => {
        const entries = fflate.unzipSync(Uint8Array.from(bytes));
        return JSON.parse(fflate.strFromU8(entries['map.json'])).nodes;
      }, [...bytes]);
      assert.deepEqual(output.map(node => [node.id, node.parentId, node.nodeLinkId]), [
        [8731, null, 8732], [8732, null, undefined], [8733, 8732, 8734], [8734, null, 8732]
      ]);
    } finally {
      await preview.close();
    }
  });

  test('the Android JMM export bridge stages the chosen branch and keeps full-map export available', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 740 }, isMobile: true, hasTouch: true });
    try {
      await preview.route(MAP_URL, async route => {
        const response = await route.fetch();
        const html = (await response.text())
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace("location.href = share ? 'mindnote:share-jmm' : 'mindnote:save-jmm';", "window.jmmExportCommand = share ? 'share-jmm' : 'save-jmm';");
        await route.fulfill({ response, body: html });
      });
      await preview.goto(MAP_URL);
      const owningId = '26691764-b0d1-4369-96ee-d428d672aa90';
      await preview.evaluate(id => {
        loadJsonData({ schemaVersion: 2, documentId: id, name: 'Main map', nodes: [
          { id: 8740, titleHtml: 'Root' },
          { id: 8741, parentId: 8740, titleHtml: 'Nested share', inBody: true, isNestedMapRoot: true },
          { id: 8742, parentId: 8741, titleHtml: 'Nested child', inBody: true },
          { id: 8743, titleHtml: 'Floating root' }
        ] });
        MindMap.enableNativeMapLibrary(null, null, true, true);
        MindMap.showJmmExport(nodes[1]);
      }, owningId);
      const dialog = preview.getByRole('dialog', { name: 'Export JMM archive' });
      await dialog.getByRole('button', { name: 'Share JMM', exact: true }).tap();
      const exported = await preview.evaluate(() => {
        const payload = MindMap.prepareNativeSharedJmm();
        const bytes = Uint8Array.from(atob(MindMap.readNativeExportChunk(0)), ch => ch.charCodeAt(0));
        MindMap.clearNativeExport();
        return { payload, map: JSON.parse(fflate.strFromU8(fflate.unzipSync(bytes)['map.json'])),
          command: window.jmmExportCommand };
      });
      assert.equal(exported.command, 'share-jmm');
      assert.equal(exported.payload.filename, 'Nested share.jmm');
      assert.equal(exported.payload.mimeType, 'application/vnd.mindmap.jmm');
      assert.notEqual(exported.map.documentId, owningId);
      assert.deepEqual(exported.map.nodes.map(node => [node.id, node.parentId, node.inBody]), [
        [8741, null, false], [8742, 8741, false]
      ]);

      await preview.evaluate(() => selectAndPan(nodes[0]));
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').tap();
      await preview.getByRole('button', { name: 'Share', exact: true }).tap();
      await preview.getByRole('button', { name: 'JMM archive', exact: true }).tap();
      await dialog.getByRole('button', { name: 'Save JMM', exact: true }).tap();
      const full = await preview.evaluate(() => {
        const payload = MindMap.prepareNativeJmm();
        const bytes = Uint8Array.from(atob(MindMap.readNativeExportChunk(0)), ch => ch.charCodeAt(0));
        MindMap.clearNativeExport();
        return { payload, map: JSON.parse(fflate.strFromU8(fflate.unzipSync(bytes)['map.json'])),
          command: window.jmmExportCommand };
      });
      assert.equal(full.command, 'save-jmm');
      assert.equal(full.payload.filename, 'Main map.jmm');
      assert.equal(full.map.documentId, owningId);
      assert.deepEqual(full.map.nodes.map(node => node.id), [8740, 8741, 8742, 8743]);
    } finally {
      await preview.close();
    }
  });

  test('a version two Canvas migrates STL assets into positioned 3D Model nodes and round trips', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 1140, height: 850 } });
    page.setDefaultTimeout(10000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      const points = 'solid source\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 20 0 0\nvertex 0 12 8\nendloop\nendfacet\nendsolid source\n';
      const positions = [[-210, -145], [130, 230]];
      const legacy = await page.evaluate(({ points, positions }) => {
        const meshPath = 'assets/1.stl';
        const feature = { id: 1, kind: 'stl', name: 'STL research', position: [3, 0, 0],
          scale: [1, 1, 1], rotation: [0, 0, 0], attachment: { name: 'research.stl', mimeType: 'model/stl', content: meshPath } };
        const map = { schemaVersion: 2, archiveVersion: 1, assets: { [meshPath]: 'model/stl' },
          nextNodeId: 250, name: 'Migration test', nodes: [
          { id: 70, titleHtml: 'Existing canvas', bodyType: 'canvas', rolledUp: false, canvasModels: [
            { id: 4, model: { solids: [feature] }, offset: positions[0] },
            { id: 6, model: { solids: [feature] }, offset: positions[1], angle: 28 }
          ] },
          { id: 83, titleHtml: 'Existing text node', parentId: 70, bodyHtml: '<p>Research context</p>' }
        ] };
        return [...fflate.zipSync({ 'map.json': fflate.strToU8(JSON.stringify(map)), [meshPath]: fflate.strToU8(points) })];
      }, { points, positions });
      const checkPositions = () => page.waitForFunction(positions => {
        const owner = nodes.find(node => node.id === 70);
        const canvas = owner?.el.querySelector(':scope > .canvas-viewport > .body-canvas');
        if (!canvas?.offsetWidth || !canvas.offsetHeight) return false;
        const bounds = canvas.getBoundingClientRect();
        const zoom = bounds.width / canvas.offsetWidth;
        return positions.every(([x, y], i) => {
          const model = nodes.find(node => node.id === 250 + i);
          const frame = model?.el.querySelector('.canvas-model-frame')?.getBoundingClientRect();
          return model?.parent === owner && frame?.width > 0
            && Math.abs((frame.left + frame.width / 2 - bounds.left) / zoom - canvas.offsetWidth / 2 - x) < 1
            && Math.abs((frame.top + frame.height / 2 - bounds.top) / zoom - canvas.offsetHeight / 2 + 14 - y) < 1;
        });
      }, positions);
      const openArchive = async (name, buffer) => {
        const chooser = page.waitForEvent('filechooser');
        await page.locator('#tbBack').click();
        await page.getByRole('button', { name: 'Import JMM' }).click();
        await (await chooser).setFiles({ name, mimeType: 'application/zip', buffer });
        await checkPositions();
        return page.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      };
      const original = await openArchive('Legacy Canvas.jmm', Buffer.from(legacy));
      assert.equal(original.schemaVersion, 4);
      assert.equal(original.appVersion, '1.0.152');
      assert.equal(original.nodes[0].bodyType, 'canvas');
      assert.equal(original.nodes[0].canvasModels, undefined);
      assert.equal(original.nodes.find(node => node.id === 83).bodyHtml, '<p>Research context</p>');
      const embedded = original.nodes.filter(node => node.bodyType === 'model3d');
      assert.deepEqual(embedded.map(node => [node.id, node.parentId, node.inBody]), [[250, 70, true], [251, 70, true]]);
      assert.deepEqual(embedded.map(node => node.modelNodeCanvasOffset), positions);
      await page.evaluate(() => setMaximized(true, nodes.find(node => node.id === 70)));
      await checkPositions();
      await page.evaluate(() => setMaximized(false));
      await checkPositions();
      const file = await readFile(await (await downloadMapArchive(page)).path());
      const meshes = await page.evaluate(file => {
        const entries = fflate.unzipSync(Uint8Array.from(file));
        return Object.entries(entries).filter(([name]) => name.endsWith('.stl')).map(([, bytes]) => fflate.strFromU8(bytes));
      }, [...file]);
      assert.deepEqual(meshes, [points]);
      await page.reload();
      const reopened = await openArchive('Migration test.jmm', file);
      assert.deepEqual(reopened.nodes.filter(node => node.bodyType === 'model3d'), embedded);
    } finally {
      await page.close();
    }
  });

  test('a face anchored circle extrudes with its host and is recoverable after host removal', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(10000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 3, nodes: [{
          id: 811, titleHtml: 'Face anchor', bodyType: 'model3d', bodyW: 286, bodyH: 252, rolledUp: false,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, kind: 'box', name: 'Base block', size: [36, 28, 14],
            position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling' }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const sheet = editor.locator('.modeling-sheet');
      await tool('Model tools').tap();
      await sheet.getByRole('button', { name: 'Top', exact: true }).tap();
      await tool('Sketch options').tap();
      await tool('Circle').tap();
      await tool('Sketch options').tap();
      await tool('Pick face').tap();
      const viewport = await editor.locator('canvas[aria-label="3D model preview"]').boundingBox();
      await page.touchscreen.tap(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
      await openExtrusionOptions(editor, 'tap');
      await sheet.getByLabel('Diameter', { exact: true }).fill('8');
      await sheet.getByLabel('Depth', { exact: true }).fill('4');
      await sheet.getByRole('button', { name: 'Extrude', exact: true }).tap();
      await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      const extrusion = await page.evaluate(() => nodes[0].canvasModels[0].model.solids[1]);
      assert.equal(extrusion.anchor?.id, 1);
      assert.ok(Math.abs(extrusion.position[2] - 7) < 0.05);
      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      const firstVertexX = async () => {
        const download = page.waitForEvent('download');
        await tool('Save STL').tap();
        const bytes = await readFile(await (await download).path());
        return bytes.readFloatLE(96);
      };
      const before = await firstVertexX();
      await tool('Base block').tap();
      await editor.getByLabel('Position X', { exact: true }).fill('12');
      await tool('Apply changes').tap();
      await tool('Extrusion').tap();
      assert.ok(Math.abs(await firstVertexX() - before - 12) < 0.01);
      await tool('Base block').tap();
      await tool('Remove solid').tap();
      await editor.getByText('The sketch anchor is unavailable.', { exact: true }).waitFor();
      await tool('Undo').tap();
      assert.equal(await page.evaluate(() => nodes[0].canvasModels[0].model.solids.length), 2);
    } finally {
      await page.close();
    }
  });

  test('a 3D Model node opens a viewport-first editor on a phone', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(10000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 3, nodes: [
          { id: 552, titleHtml: 'Research map' },
          { id: 553, parentId: 552, titleHtml: '8', name: 'Height' }
        ] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.node.selected > .titlebar > .dots').tap();
      await page.locator('#menu').getByRole('button', { name: 'Create', exact: true }).tap();
      await page.getByRole('button', { name: 'Create child' }).tap();
      assert.ok(await page.locator('.type-menu > button').count() <= 7);
      await page.locator('.type-menu').getByRole('button', { name: '3D Model', exact: true }).tap();
      await page.locator('.node.selected .model-node-view').getByRole('button', { name: '3D modeling' }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const stage = await editor.locator('.modeling-stage').boundingBox();
      assert.ok(stage.height > 630);
      assert.equal(await editor.locator('.modeling-panel').isVisible(), false);
      await tool('Sketch options').tap();
      await tool('Corner rectangle').tap();
      await tool('Sketch dimension').tap();
      const sheet = editor.locator('.modeling-sheet');
      await sheet.getByLabel('Width', { exact: true }).fill('1.5 cm');
      await sheet.getByLabel('Height', { exact: true }).fill('=$Height-2');
      await sheet.getByLabel('Depth', { exact: true }).fill('4');
      await sheet.getByRole('button', { name: 'Extrude', exact: true }).tap();
      await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      await tool('Done').tap();
      const image = page.locator('.node.selected .model-node-view').getByRole('img');
      const before = await image.evaluate(async img => { await img.decode(); return img.src; });
      assert.equal(await page.evaluate(() => selected.bodyType), 'model3d');
      assert.deepEqual(await page.evaluate(() => selected.canvasModels[0].model.solids[0].profile[2]), [15, 6]);
      await page.evaluate(() => { nodes.find(node => node.name === 'Height').titleHtml = '11'; markMapDirty(); });
      await page.waitForFunction(src => document.querySelector('.model-node-view img')?.src !== src, before);
      await image.evaluate(img => img.decode());
    } finally {
      await page.close();
    }
  });

  test('a 3D Model preview orbits its center of mass on screen-relative axes', async () => {
    const page = await browser.newPage({ offline: true, isMobile: true, hasTouch: true, viewport: { width: 393, height: 840 } });
    page.setDefaultTimeout(10000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      const initial = await page.evaluate(() => {
        const box = (id, side, x) => ({ id, kind: 'box', name: 'Box ' + id, size: [side, side, side],
          position: [x, 0, 0], scale: [1, 1, 1], rotation: [0, 0, 0] });
        const model = { solids: [box(1, 20, 0), box(2, 2, 60)] };
        loadJsonData({ schemaVersion: 3, nodes: [{
          id: 88, titleHtml: 'Orbit test', bodyType: 'model3d', rolledUp: false, bodyW: 298, bodyH: 280,
          modelNodeView: { direction: [0, -1, 0], roll: 0 }, canvasModels: [{ id: 1, model }]
        }] });
        selectAndPan(nodes[0]);
        return nodes[0].modelNodeView;
      });
      const image = page.locator('.model-node-view').getByRole('img');
      const decoded = () => image.evaluate(async img => { await img.decode(); return img.src; });
      await decoded();
      const frame = await image.boundingBox();
      const container = await page.locator('.model-node-view').boundingBox();
      assert.ok(frame.width >= Math.min(container.width, container.height) - 9, 'The preview uses the model body without reserving handle space');
      const x = frame.x + frame.width / 2, y = frame.y + frame.height / 2;
      // The mass center is inside the large block. The bounding-box center lies between the two solids.
      const hit = await page.evaluate(({ x, y }) => MindMap.pickCanvasModelAt(nodes[0], x, y), { x, y });
      assert.equal(hit?.solid, 1);

      const touch = await page.context().newCDPSession(page);
      const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      const pose = () => page.evaluate(() => nodes[0].modelNodeView);
      const dot = (a, b) => a.reduce((sum, n, i) => sum + n * b[i], 0);
      function cameraAxes({ direction: [a, b, c], roll }) {
        const length = Math.hypot(a, b);
        const right = [-b / length, a / length, 0];
        const up = [-c * right[1], c * right[0], a * right[1] - b * right[0]];
        const angle = roll * Math.PI / 180;
        return {
          right: right.map((n, i) => n * Math.cos(angle) + up[i] * Math.sin(angle)),
          up: up.map((n, i) => n * Math.cos(angle) - right[i] * Math.sin(angle))
        };
      }
      async function dragPoints(pointsAt, staggered = false) {
        const old = await decoded();
        const start = pointsAt(0);
        if (staggered) await send('touchStart', start.slice(0, 1));
        await send('touchStart', start);
        for (let i = 1; i <= 8; i++) await send('touchMove', pointsAt(i / 8));
        await send('touchEnd', []);
        await page.waitForFunction(old => document.querySelector('.model-node-view img')?.src !== old, old);
        return pose();
      }
      const tilt = await dragPoints(t => [{ id: 1, x, y: y + 56 * t }]);
      assert.ok(tilt.direction[2] > .35, 'A downward drag tilts the model toward the viewer');
      assert.ok(dot(cameraAxes(initial).right, cameraAxes(tilt).right) > .9999);
      const turned = await dragPoints(t => [{ id: 1, x: x + 56 * t, y }]);
      assert.ok(dot(tilt.direction, turned.direction) < .95);
      assert.ok(dot(cameraAxes(tilt).up, cameraAxes(turned).up) > .9999,
        'A sideways drag orbits around the current screen vertical even after a tilt');
      const viewport = await page.evaluate(() => readJmmViewport());
      let previous = turned;
      for (const staggered of [false, true]) {
        const twisted = await dragPoints(t => [-1, 1].map((sign, i) => ({ id: i + 1,
          x: x + 14 * t + sign * (24 + 24 * t) * Math.cos(t * Math.PI / 4),
          y: y + 12 * t + sign * (24 + 24 * t) * Math.sin(t * Math.PI / 4) })), staggered);
        assert.ok(dot(twisted.direction, previous.direction) > .9999, 'A twist changes roll without changing the viewing direction');
        assert.ok(Math.abs(Math.abs(((twisted.roll - previous.roll + 540) % 360) - 180) - 45) < 3);
        assert.deepEqual(await page.evaluate(() => readJmmViewport()), viewport, 'Twisting the model leaves map zoom and pan unchanged');
        previous = twisted;
      }
      const after = await image.boundingBox();
      for (const key of ['x', 'y', 'width', 'height']) {
        assert.ok(Math.abs(after[key] - frame[key]) < .1, 'The pivot and preview scale remain fixed during orbit');
      }
      const solids = await page.evaluate(() => nodes[0].canvasModels[0].model.solids.map(({ position, rotation }) => [position, rotation]));
      assert.deepEqual(solids, [[[0, 0, 0], [0, 0, 0]], [[60, 0, 0], [0, 0, 0]]]);
    } finally {
      await page.close();
    }
  });

  test('the 3D workbench saves wireframe with dashed occluded edges', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 4, name: 'Wireframe test', nodes: [{
          id: 825, titleHtml: 'Block', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, kind: 'box', name: 'Block', size: [44, 34, 20], position: [0, 0, 0],
            rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      const node = page.locator('.model-node-view');
      const image = node.getByRole('img', { name: '3D model' });
      const pixels = () => image.evaluate(async img => {
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const context = canvas.getContext('2d');
        context.drawImage(img, 0, 0);
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        const hiddenPixels = new Set();
        let opaque = 0, visible = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (!data[i + 3]) continue;
          opaque++;
          if (data[i] === 25 && data[i + 1] === 54 && data[i + 2] === 76) visible++;
          if (data[i] === 115 && data[i + 1] === 131 && data[i + 2] === 149) hiddenPixels.add(i / 4);
        }
        const hidden = hiddenPixels.size;
        const neighbors = [-1, 1, -canvas.width, canvas.width, -canvas.width - 1, -canvas.width + 1,
          canvas.width - 1, canvas.width + 1];
        let dashes = 0;
        // A box has three occluded edges. Each dash is an isolated run of pixels along those edges.
        for (const first of hiddenPixels) {
          hiddenPixels.delete(first);
          const run = [first];
          while (run.length) {
            const pixel = run.pop();
            for (const step of neighbors) if (hiddenPixels.delete(pixel + step)) run.push(pixel + step);
          }
          dashes++;
        }
        return { src: img.src, opaque, visible, hidden, dashes };
      });
      const shaded = await pixels();
      const open = () => node.getByRole('button', { name: '3D modeling' }).tap();
      await open();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      await tool('Model tools').tap();
      const wireframe = tool('Wireframe');
      assert.equal(await wireframe.getAttribute('aria-pressed'), 'false');
      await wireframe.tap();
      assert.equal(await wireframe.getAttribute('aria-pressed'), 'true');
      await tool('Undo').tap();
      assert.equal(await wireframe.getAttribute('aria-pressed'), 'false');
      await tool('Redo').tap();
      assert.equal(await wireframe.getAttribute('aria-pressed'), 'true');
      await tool('Done').tap();
      await page.waitForFunction(src => document.querySelector('.model-node-view img')?.src !== src, shaded.src);
      const wire = await pixels();
      assert.ok(wire.opaque < shaded.opaque / 10, 'Wireframe clears the surface fill');
      assert.ok(wire.visible > 300 && wire.hidden > 50 && wire.dashes > 12, JSON.stringify({ ...wire, src: undefined }));
      await open();
      await tool('Model tools').tap();
      const hideLines = tool('Hide hidden lines');
      assert.equal(await hideLines.getAttribute('aria-pressed'), 'false');
      await hideLines.tap();
      assert.equal(await hideLines.getAttribute('aria-pressed'), 'true');
      await tool('Undo').tap();
      assert.equal(await hideLines.getAttribute('aria-pressed'), 'false');
      await tool('Redo').tap();
      assert.equal(await hideLines.getAttribute('aria-pressed'), 'true');
      await tool('Done').tap();
      await page.waitForFunction(src => document.querySelector('.model-node-view img')?.src !== src, wire.src);
      const visibleOnly = await pixels();
      assert.equal(visibleOnly.hidden, 0);
      assert.ok(Math.abs(visibleOnly.visible - wire.visible) <= 2, 'Visible edges remain after removing the dashes');
      const bytes = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Wireframe test.jmm', mimeType: 'application/zip', buffer: bytes });
      await page.waitForFunction(() => nodes[0]?.id === 825);
      assert.equal((await pixels()).src, visibleOnly.src);
      await node.getByRole('img', { name: '3D model' }).tap();
      await open();
      await tool('Model tools').tap();
      assert.equal(await wireframe.getAttribute('aria-pressed'), 'true');
      assert.equal(await hideLines.getAttribute('aria-pressed'), 'true');
      await wireframe.tap();
      await tool('Done').tap();
      await page.waitForFunction(src => document.querySelector('.model-node-view img')?.src === src, shaded.src);
    } finally {
      await page.close();
    }
  });

  test('per-solid material and shading color render in the editor and survive JMM save', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 780, height: 820 } });
    page.setDefaultTimeout(13000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const box = (id, name, x) => ({ id, kind: 'box', name, position: [x, 0, 0], rotation: [0, 0, 0],
          scale: [1, 1, 1], size: [13, 14, 16] });
        loadJsonData({ schemaVersion: 4, name: 'Solid appearance', nodes: [{
          id: 858, titleHtml: 'Solid appearance', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          modelNodeView: { direction: [.1, -.95, .3], roll: 0 },
          canvasModels: [{ id: 1, model: { solids: [box(1, 'First solid', -11), box(2, 'Second solid', 11)] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      const preview = page.locator('.model-node-view');
      const image = preview.getByRole('img', { name: '3D model' });
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const panel = editor.locator('.modeling-panel');
      const surface = editor.locator('.modeling-stage canvas');
      const decoded = () => image.evaluate(async img => { await img.decode(); return img.src; });
      const waitForChange = source => page.waitForFunction(source => {
        const img = document.querySelector('.model-node-view img');
        return img?.complete && img.src !== source;
      }, source);
      const openSolid = async () => {
        await preview.getByRole('button', { name: '3D modeling', exact: true }).click();
        await tool('Model tools').click();
        await tool('Solids and coordinates').click();
        await tool('First solid').click();
      };
      const redPixels = uri => page.evaluate(async src => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const context = canvas.getContext('2d');
        context.drawImage(img, 0, 0);
        const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] && data[i] > 80 && data[i] > 1.7 * (data[i + 1] + 1) && data[i] > 2.4 * (data[i + 2] + 1)) count++;
        }
        return count;
      }, uri);
      const looks = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids.map(solid => solid.appearance ?? null));
      const original = await decoded();
      await openSolid();
      const material = panel.getByLabel('Material');
      const color = panel.getByRole('textbox', { name: 'Shading color', exact: true });
      const picker = panel.getByLabel('Picker', { exact: true });
      assert.equal(await material.inputValue(), 'matte');
      assert.equal(await color.inputValue(), '#597a9d');
      await material.selectOption('satin');
      await picker.fill('#cc330f');
      assert.equal(await color.inputValue(), '#cc330f');
      await color.fill('cc330f');
      assert.equal(await picker.inputValue(), '#cc330f');
      await tool('Apply changes').click();
      assert.deepEqual(await looks(), [{ material: 'satin', color: '#cc330f' }, null]);
      const screenshot = await surface.screenshot();
      assert.ok(await redPixels('data:image/png;base64,' + screenshot.toString('base64')) > 250);
      await tool('Done').click();
      await waitForChange(original);
      const satin = await decoded();
      assert.ok(await redPixels(satin) > 250);

      await openSolid();
      await material.selectOption('metal');
      await tool('Done').click();
      await waitForChange(satin);
      const metal = await decoded();
      assert.ok(await redPixels(metal) > 250);
      assert.deepEqual(await looks(), [{ material: 'metal', color: '#cc330f' }, null]);

      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 4, nodes: [{ id: 859, titleHtml: 'Empty map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').click();
      await page.getByRole('button', { name: 'Import JMM' }).click();
      await (await chooser).setFiles({ name: 'Solid appearance.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 858);
      assert.deepEqual(await looks(), [{ material: 'metal', color: '#cc330f' }, null]);
      assert.equal(await decoded(), metal);
    } finally {
      await page.close();
    }
  });

  test('an embedded 3D preview switches wireframe directly in the document', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 4, name: 'Embedded model', nodes: [{
          id: 826, titleHtml: 'Document', bodyType: 'document', rolledUp: false, bodyW: 300, bodyH: 360,
          bodyHtml: '<p>Model reference</p>'
        }, {
          id: 827, parentId: 826, titleHtml: 'Model reference', bodyType: 'model3d', inBody: true,
          isNestedMapRoot: true, modelNodePlacement: { x: 24, y: 42, bodyW: 154, bodyH: 160, rolledUp: false },
          modelNodeView: { direction: [0, -0.8, 0.6], roll: 18 },
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, kind: 'box', name: 'Block', size: [44, 34, 20], position: [0, 0, 0],
            rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      const preview = page.locator('.model-node-view');
      const controls = preview.locator('.model-node-controls');
      const image = preview.getByRole('img', { name: '3D model' });
      const button = preview.getByRole('button', { name: 'Wireframe', exact: true });
      const launch = preview.getByRole('button', { name: '3D modeling', exact: true });
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const imageSource = () => image.evaluate(async img => {
        await img.decode();
        return img.src;
      });
      const viewPose = () => page.evaluate(() => nodes.find(node => node.id === 827).modelNodeView);
      const waitForImage = (source, equal) => page.waitForFunction(({ source, equal }) => {
        const image = document.querySelector('.model-node-view img');
        return image?.complete && (image.src === source) === equal;
      }, { source, equal });
      const shaded = await imageSource();
      const pose = await viewPose();
      assert.equal(await controls.isVisible(), false, 'Selecting the document keeps the embedded model controls hidden');
      await image.tap();
      await button.waitFor();
      assert.equal(await launch.isVisible(), true);
      await page.locator('.title').getByText('Document', { exact: true }).tap();
      assert.equal(await controls.isVisible(), false);
      await image.tap();
      assert.ok(await button.evaluate(control => {
        const body = control.closest('.model-node-view').getBoundingClientRect();
        const bounds = control.getBoundingClientRect();
        return bounds.left >= body.left && bounds.right <= body.right;
      }), 'The Wireframe button fits the narrow preview');
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
      await button.tap();
      await waitForImage(shaded, false);
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      assert.equal(await editor.count(), 0);
      assert.deepEqual(await viewPose(), pose);
      const wire = await imageSource();
      const hideLines = preview.getByRole('button', { name: 'Hide hidden lines', exact: true });
      assert.ok(await hideLines.evaluate(control =>
        control.getBoundingClientRect().right <= control.closest('.model-node-view').getBoundingClientRect().right));
      await hideLines.tap();
      await waitForImage(wire, false);
      const visibleOnly = await imageSource();
      assert.equal(await hideLines.getAttribute('aria-pressed'), 'true');
      const bytes = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Embedded model.jmm', mimeType: 'application/zip', buffer: bytes });
      await page.waitForFunction(() => nodes.some(node => node.id === 827 && node.parent?.id === 826 && node._inBody));
      await waitForImage(visibleOnly, true);
      await image.tap();
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      await button.focus();
      await button.press('Space');
      await waitForImage(shaded, true);
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
      assert.equal(await editor.count(), 0);
      assert.deepEqual(await viewPose(), pose);
    } finally {
      await page.close();
    }
  });

  test('a read-only embedded 3D preview changes wireframe only for that view', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 4, name: 'Read-only model references', nodes: [{
          id: 828, titleHtml: 'Read-only document', bodyType: 'document', bodyMode: 'view',
          rolledUp: false, bodyW: 300, bodyH: 515, bodyHtml: '<p>Embedded references</p>'
        }, {
          id: 829, parentId: 828, titleHtml: 'Source model', bodyType: 'model3d', rolledUp: true,
          canvasModels: [{ id: 1, wireframe: true, model: { solids: [{
            id: 1, kind: 'box', name: 'Block', size: [44, 34, 20], position: [0, 0, 0],
            rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }, ...['First reference', 'Second reference'].map((titleHtml, index) => ({
          id: 830 + index, parentId: 828, shadowSourceId: 829, titleHtml, bodyType: 'model3d',
          inBody: true, isNestedMapRoot: true,
          modelNodePlacement: { x: 24, y: 45 + 205 * index, bodyW: 170, bodyH: 160, rolledUp: false }
        }))] });
        selectAndPan(nodes[0]);
      });
      const preview = title => page.locator('.title').getByText(title, { exact: true })
        .locator('xpath=../..').locator('.model-node-view');
      const first = preview('First reference');
      const second = preview('Second reference');
      const toggle = view => view.locator('.model-wireframe-button');
      const image = view => view.getByRole('img', { name: '3D model' });
      const imageSource = view => image(view).evaluate(async img => {
        await img.decode();
        return img.src;
      });
      const waitForStyle = value => page.waitForFunction(({ value, title }) => {
        const reference = nodes.find(node => node.text === title);
        const img = reference?.el.querySelector('.model-node-view img');
        return img?.complete && img.src === value;
      }, { value, title: 'First reference' });
      const snapshot = () => page.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      const wire = await imageSource(first);
      assert.equal(await imageSource(second), wire);
      assert.equal(await toggle(first).isVisible(), false);
      assert.equal(await toggle(second).isVisible(), false);
      await image(first).tap();
      assert.equal(await toggle(first).isVisible(), true);
      assert.equal(await toggle(second).isVisible(), false);
      assert.equal(await toggle(first).getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await page.evaluate(() => [830, 831].map(id => {
        const view = nodes.find(node => node.id === id);
        return [isReadingNote(view), view._source?.id];
      })), [[true, 829], [true, 829]]);
      const original = await snapshot();
      const hideLines = first.getByRole('button', { name: 'Hide hidden lines', exact: true });
      await hideLines.tap();
      await page.waitForFunction(source => [...document.querySelectorAll('.model-node-view img')]
        .some(img => img.complete && img.src !== source), wire);
      assert.equal(await imageSource(second), wire);
      assert.equal(await hideLines.getAttribute('aria-pressed'), 'true');
      await hideLines.tap();
      await waitForStyle(wire);
      await toggle(first).tap();
      await page.waitForFunction(source => [...document.querySelectorAll('.model-node-view img')]
        .some(img => img.complete && img.src !== source), wire);
      const shaded = await imageSource(first);
      assert.notEqual(shaded, wire);
      assert.equal(await toggle(first).getAttribute('aria-pressed'), 'false');
      assert.equal(await imageSource(second), wire);
      assert.equal(await toggle(second).getAttribute('aria-pressed'), 'true');
      await image(second).tap();
      assert.equal(await toggle(first).isVisible(), false);
      assert.equal(await toggle(second).isVisible(), true);
      await image(first).tap();
      await toggle(first).tap();
      await waitForStyle(wire);
      assert.equal(await toggle(first).getAttribute('aria-pressed'), 'true');
      await toggle(first).tap();
      await waitForStyle(shaded);
      assert.equal(await page.getByRole('dialog', { name: '3D modeling' }).count(), 0);
      const saved = await snapshot();
      assert.deepEqual(saved, original);
      await page.evaluate(map => loadJsonData(map), saved);
      await waitForStyle(wire);
      assert.equal(await toggle(first).getAttribute('aria-pressed'), 'true');
      assert.equal(await imageSource(second), wire);
    } finally {
      await page.close();
    }
  });

  test('the 3D sketch stage supports direct creation, resizing, moving and exact dimensions', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 4, nodes: [
          { id: 895, titleHtml: 'Sketches', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252 },
          { id: 896, parentId: 895, titleHtml: '9', name: 'Radius' }
        ] });
        selectAndPan(nodes[0]);
      });
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling' }).tap();
      await open();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      await tool('Model tools').tap();
      await tool('Top').tap();
      const sheet = editor.locator('.modeling-sheet');
      const centerOf = async locator => {
        const { x, y, width, height } = await locator.boundingBox();
        return [x + width / 2, y + height / 2];
      };
      const grip = name => centerOf(editor.locator('[data-sketch-grip="' + name + '"]'));
      const stageCenter = () => centerOf(editor.locator('.modeling-stage canvas'));
      const touch = await page.context().newCDPSession(page);
      const send = (type, point) => touch.send('Input.dispatchTouchEvent', {
        type, touchPoints: point ? [{ x: point[0], y: point[1], id: 1 }] : []
      });
      const drag = async (from, to) => {
        await send('touchStart', from);
        for (let i = 1; i <= 6; i++) await send('touchMove', from.map((value, axis) => value + (to[axis] - value) * i / 6));
        await send('touchEnd');
      };
      const choose = async name => {
        await tool('Sketch options').tap();
        await tool(name).tap();
      };
      const dimension = name => tool('Sketch ' + name.toLowerCase());
      const length = async name => Number((await dimension(name).textContent()).match(/[\d.]+/)[0]);
      const setDimension = async (name, value) => {
        await dimension(name).tap();
        const field = editor.getByRole('textbox', { name: name + ' on sketch', exact: true });
        await field.fill(value);
        await field.press('Enter');
      };
      const extrude = async () => {
        assert.equal(await sheet.isVisible(), false);
        await openExtrusionOptions(editor, 'tap');
        await tool('Extrude').tap();
        await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      };
      const sketches = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids.map(solid => solid.sketch));

      await choose('Circle');
      await page.touchscreen.tap(...await stageCenter());
      const center = await grip('center');
      await drag(center, [center[0] + 53, center[1]]);
      const radius = await length('Radius');
      const rim = await grip(0);
      await drag(rim, [rim[0] + 28, rim[1]]);
      assert.ok(await length('Radius') > radius);
      const sizeAfterResize = await length('Radius');
      const beforeMove = await grip('center');
      await page.touchscreen.tap(...beforeMove);
      assert.equal(await editor.locator('[data-sketch-grip="center"]').getAttribute('data-selected'), '');
      await drag(beforeMove, [beforeMove[0] - 27, beforeMove[1] + 30]);
      assert.ok((await grip('center'))[0] < beforeMove[0] - 18);
      assert.equal(await length('Radius'), sizeAfterResize);
      await dimension('Radius').tap();
      const radiusField = editor.getByRole('textbox', { name: 'Radius on sketch' });
      await radiusField.fill('$Remainder mm');
      await radiusField.evaluate(input => input.setSelectionRange(2, 2));
      await radiusField.press('a');
      const radiusSuggestion = editor.getByRole('option', { name: '$Radius', exact: true });
      await radiusSuggestion.waitFor();
      await radiusField.press('Escape');
      assert.equal(await radiusSuggestion.isVisible(), false);
      assert.equal(await radiusField.isVisible(), true);
      await radiusField.press('Backspace');
      await radiusSuggestion.tap();
      assert.equal(await radiusField.inputValue(), '$Radius mm');
      assert.equal(await radiusField.evaluate(input => document.activeElement === input), true);
      await radiusField.press('Enter');
      assert.equal(await length('Radius'), 9);
      await extrude();
      assert.equal((await sketches())[0].size[0], 18);
      assert.match((await sketches())[0].inputs.size[0], /\$Radius/);

      for (const [name, centered] of [['Centered rectangle', true], ['Corner rectangle', false]]) {
        await choose(name);
        const [x, y] = await stageCenter();
        const anchor = centered ? [x, y] : [x - 42, y + 32];
        await page.touchscreen.tap(...anchor);
        await drag(anchor, [x + 44, y - 38]);
        const width = await length('Width'), height = await length('Height');
        const fixedGrip = centered ? 'center' : 1;
        const fixed = await grip(fixedGrip);
        const a = await grip(0), b = await grip(3);
        const edge = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        await drag(edge, [edge[0] - 25, edge[1]]);
        assert.ok(await length('Width') > width);
        assert.equal(await length('Height'), height);
        assert.ok(Math.abs((await grip(fixedGrip))[0] - fixed[0]) < 2);
        const beforeCorner = await length('Width');
        const corner = await grip(2);
        await drag(corner, [corner[0] + 18, corner[1] - 20]);
        assert.ok(await length('Width') > beforeCorner);
        assert.ok(await length('Height') > height);
        const grown = await length('Width');
        const left = await grip(0), top = await grip(3);
        const [edgeX, edgeY] = [(left[0] + top[0]) / 2, (left[1] + top[1]) / 2];
        await page.mouse.move(edgeX, edgeY);
        await page.mouse.down();
        await page.mouse.move(edgeX + 14, edgeY, { steps: 5 });
        await page.mouse.up();
        assert.ok(await length('Width') < grown);
        await setDimension('Width', '1.5 cm');
        await setDimension('Height', '10');
        assert.equal(await length('Width'), 15);
        assert.equal(await length('Height'), 10);
        await extrude();
      }
      assert.deepEqual((await sketches()).slice(1).map(sketch => [sketch.tool, sketch.size]), [
        ['center', [15, 10]], ['corner', [15, 10]]
      ]);

      await tool('Done').tap();
      await page.evaluate(() => {
        nodes.find(node => node.id === 896).titleHtml = '11';
        renderMapLayout(true, true);
      });
      await open();
      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      await editor.locator('.modeling-features button').first().tap();
      await tool('Edit sketch').tap();
      assert.equal(await sheet.isVisible(), false);
      assert.equal(await length('Radius'), 11);
      await setDimension('Radius', '6');
      await tool('Done').tap();
      await editor.waitFor({ state: 'hidden' });
      assert.equal((await sketches())[0].size[0], 12);
    } finally {
      await page.close();
    }
  });

  test('circle sketching keeps the view and separates touch orbit from radius editing', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 880, titleHtml: 'Orbit while sketching', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          modelNodeView: { direction: [0, -.6, .8], roll: 0 }
        }] });
        selectAndPan(nodes[0]);
      });
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const view = () => page.evaluate(() => nodes[0].modelNodeView.direction);
      const surface = editor.locator('.modeling-stage canvas');
      const radius = tool('Sketch radius');
      const center = editor.locator('[data-sketch-grip="center"]');
      const rim = editor.locator('[data-sketch-grip="0"]');
      const centerOf = async locator => {
        const { x, y, width, height } = await locator.boundingBox();
        return [x + width / 2, y + height / 2];
      };
      const touch = await page.context().newCDPSession(page);
      async function drag([x, y], dx, dy) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      }
      async function openCircle() {
        await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
        await tool('Sketch options').tap();
        await tool('Circle').tap();
      }
      async function closeEditor() {
        await tool('Done').tap();
        await editor.waitFor({ state: 'detached' });
      }

      const initial = await view();
      await openCircle();
      assert.equal(await surface.getAttribute('data-sketch-view'), 'orbit');
      await closeEditor();
      const unchanged = await view();
      assert.ok(Math.hypot(...unchanged.map((value, i) => value - initial[i])) < 1e-5);

      await openCircle();
      const [x, y] = await centerOf(surface);
      await drag([x, y], 45, -18);
      assert.equal(await center.isVisible(), false, 'Dragging first orbits without placing a center');
      assert.equal(await radius.isVisible(), false);
      await page.touchscreen.tap(x + 25, y + 24);
      const placed = await centerOf(center);
      await drag(placed, 46, 0);
      assert.ok(await radius.isVisible());
      const created = Number.parseFloat((await radius.textContent()).slice(2));
      const point = await centerOf(rim);
      const direction = point.map((value, i) => value - placed[i]);
      await drag(point, direction[0] * .55, direction[1] * .55);
      const resized = await radius.textContent();
      assert.ok(Number.parseFloat(resized.slice(2)) > created);
      const beforeOrbit = await centerOf(center);
      await drag([x - 100, y - 85], -42, 34);
      const afterOrbit = await centerOf(center);
      assert.ok(Math.hypot(...afterOrbit.map((value, i) => value - beforeOrbit[i])) > 3);
      assert.equal(await radius.textContent(), resized);
      await closeEditor();
      const rotated = await view();
      assert.ok(Math.hypot(...rotated.map((value, i) => value - initial[i])) > .05);
    } finally {
      await page.close();
    }
  });

  test('a surface sketch keeps its zoom when the view turns', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 780, height: 820 } });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 4, nodes: [{
          id: 846, titleHtml: 'Surface drawing', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [{ id: 1, kind: 'box', name: 'Base',
            position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], size: [48, 46, 12] }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).click();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const stage = editor.locator('.modeling-stage canvas');
      const { x, y, width, height } = await stage.boundingBox();
      const cx = x + width / 2, cy = y + height / 2;
      async function widthAtCurrentZoom() {
        await tool('Sketch options').click();
        await tool('Centered rectangle').click();
        await tool('Sketch options').click();
        await tool('Pick face').click();
        await page.mouse.click(cx, cy);
        await page.mouse.click(cx, cy);
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx + 56, cy - 38, { steps: 5 });
        await page.mouse.up();
        const label = await tool('Sketch width').textContent();
        return Number.parseFloat(label);
      }
      const atFit = await widthAtCurrentZoom();
      assert.ok(atFit > 0);
      await tool('Pointer').click();
      await page.mouse.move(cx, cy);
      const zoomIn = () => stage.evaluate(canvas => canvas.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -540, bubbles: true, cancelable: true
      })));
      await zoomIn();
      const zoomed = await widthAtCurrentZoom();
      assert.ok(zoomed < atFit * .85, `Zoomed sketch width ${zoomed} should be smaller than ${atFit}`);
      const edge = editor.locator('[data-sketch-grip="2"]');
      const beforeZoom = await edge.boundingBox();
      await zoomIn();
      await page.waitForFunction(before => {
        const grip = document.querySelector('[data-sketch-grip="2"]');
        return grip.getBoundingClientRect().x > before + 5;
      }, beforeZoom.x);
      assert.equal(Number.parseFloat(await tool('Sketch width').textContent()), zoomed);
    } finally {
      await page.close();
    }
  });

  test('the sketch ruler places and edits geometry-aware dimensions offline', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 }, isMobile: true,
      hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const sketch = (id, tool, origin, size, profile) => ({ id, kind: 'sketch', name: tool + ' ' + id,
          position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], profile,
          sketch: { tool, origin, size, unit: 'mm', inputs: { origin: ['', ''], size: size.map(() => '') } } });
        const circle = (id, x, y) => sketch(id, 'circle', [x, y], [3], Array.from({ length: 64 }, (_, i) => [
          x + 1.5 * Math.cos(i * Math.PI / 32), y + 1.5 * Math.sin(i * Math.PI / 32)
        ]));
        const line = (id, profile) => ({ id, kind: 'sketch', name: 'Lines ' + id, position: [0, 0, 0],
          rotation: [0, 0, 0], scale: [1, 1, 1], profile,
          sketch: { tool: 'path', unit: 'mm', inputs: {}, path: {
            start: profile[0], closed: false, segments: profile.slice(1).map(point => ({ kind: 'line', points: [point] }))
          } } });
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 859, titleHtml: 'Sketch dimensions', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [
            sketch(1, 'corner', [-34, -16], [16, 20], [[-34, -16], [-18, -16], [-18, 4], [-34, 4]]),
            line(2, [[-10, -9], [2, -9], [2, 7]]), line(3, [[11, -12], [26, -12]]),
            circle(4, 14, -3), circle(5, 17, 1)
          ] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const surface = editor.locator('.modeling-stage canvas');
      const ruler = tool('Sketch dimension');
      const overlay = editor.locator('.modeling-dimension-overlay');
      const label = overlay.locator('[data-dimension]');
      const rulerInput = overlay.getByRole('textbox', { name: 'Dimension value' });
      const data = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids.map(solid => solid.sketch));
      const reset = async () => { await ruler.tap(); await ruler.tap(); };
      const value = async (kind, expected) => {
        await overlay.locator('[data-dimension="' + kind + '"]:visible').waitFor();
        assert.ok(Math.abs(Number(await label.getAttribute('data-value')) - expected) < .001, kind);
      };
      const measureBy = name => overlay.getByRole('button', { name, exact: true });
      let dots;
      const readDots = async () => {
        await measureBy('Points').tap();
        const bounds = await surface.boundingBox();
        dots = await overlay.locator('.target-point').evaluateAll((markers, { x, y }) => markers.map(marker =>
          [x + Number(marker.getAttribute('cx')), y + Number(marker.getAttribute('cy'))]), bounds);
        await measureBy('Edges').tap();
      };
      const dot = index => dots[index];
      const midpoint = (a, b) => a.map((coordinate, i) => (coordinate + b[i]) / 2);
      const tap = point => page.touchscreen.tap(...point);
      const client = await page.context().newCDPSession(page);
      const drag = async (point, dx, dy) => {
        const [x, y] = point;
        await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
        await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      const adjust = async (name, text) => {
        const button = overlay.getByRole('button', { name: new RegExp('Edit ' + name, 'i') });
        const input = name === 'angle' ? overlay.getByRole('textbox', { name: 'Angle value' }) : rulerInput;
        await button.waitFor();
        const { x, y, width, height } = await button.boundingBox();
        await page.touchscreen.tap(x + width / 2, y + height / 2);
        if (name === 'angle') {
          assert.equal(await input.isVisible(), false);
          await page.touchscreen.tap(x + width / 2, y + height / 2);
        }
        await input.waitFor();
        await input.fill(text);
        await input.press('Enter');
        await input.waitFor({ state: 'hidden' });
      };

      await ruler.tap();
      assert.equal(await measureBy('Edges').getAttribute('aria-pressed'), 'true');
      assert.equal(await overlay.locator('.target-point').count(), 0);
      await readDots();
      const edgeNearTouch = midpoint(dot(7), dot(8));
      await tap([edgeNearTouch[0], edgeNearTouch[1] + 22]);
      await overlay.locator('.selected-geometry[data-dimension-target="3:edge-0"]').waitFor({ state: 'attached' });
      assert.equal(await overlay.locator('.selected-point').count(), 0);
      await reset();
      const rectangleBottom = midpoint(await dot(0), await dot(1));
      await drag(rectangleBottom, 0, 43);
      await value('Edge length', 16);
      assert.ok(await overlay.locator('.extension').count() >= 2);
      await adjust('edge length', '1.8 cm');
      assert.deepEqual((await data())[0].size, [18, 20]);
      await value('Edge length', 18);

      await reset();
      await readDots();
      await tap(midpoint(await dot(0), await dot(1)));
      await tap(midpoint(await dot(2), await dot(3)));
      await value('Parallel spacing', 20);
      assert.equal(await overlay.locator('.edge-continuation').count(), 0);

      await reset();
      await tap(midpoint(dot(0), dot(1)));
      await tap(midpoint(dot(7), dot(8)));
      await value('Parallel spacing', 4);
      const spaced = await overlay.locator('.indicator').first().getAttribute('points');
      const dotted = await overlay.locator('.edge-continuation').getAttribute('points');
      const parse = points => points.split(' ').map(point => point.split(',').map(Number));
      const [base, foot] = parse(spaced);
      const [extended, endpoint] = parse(dotted);
      const stageBounds = await surface.boundingBox();
      assert.ok(Math.abs(base[0] - foot[0]) < .001);
      assert.ok(Math.abs(base[0] - (dot(1)[0] - stageBounds.x)) < .01);
      assert.deepEqual(extended, foot);
      assert.ok(Math.abs(extended[1] - endpoint[1]) < .001);
      assert.ok(Math.abs(endpoint[0] - (dot(7)[0] - stageBounds.x)) < .01);
      await adjust('parallel spacing', '9');
      await value('Parallel spacing', 9);
      const positions = await page.evaluate(() => nodes[0].canvasModels[0].model.solids.map(solid => solid.position));
      assert.deepEqual(positions[0], [0, 0, 0]);
      assert.deepEqual(positions[2], [0, 5, 0]);
      await adjust('parallel spacing', '4');
      await value('Parallel spacing', 4);

      await reset();
      await tap(midpoint(dot(0), dot(1)));
      await tap(midpoint(dot(1), dot(2)));
      await value('Angle', 90);
      assert.equal(await overlay.locator('span[aria-label="Angle 90°"]').isVisible(), true);
      assert.equal(await overlay.getByRole('button', { name: /Edit angle/ }).count(), 0);

      await reset();
      await tap(midpoint(await dot(4), await dot(5)));
      await tap(midpoint(await dot(5), await dot(6)));
      await value('Angle', 90);
      await adjust('angle', '120°');
      await value('Angle', 120);
      const corner = (await data())[1].path;
      assert.deepEqual(corner.start, [-10, -9]);
      assert.deepEqual(corner.segments[0].points[0], [2, -9]);
      assert.ok(Math.abs(corner.segments[1].points[0][0] - 10) < .0001);
      assert.ok(Math.abs(corner.segments[1].points[0][1] - (-9 + 8 * Math.sqrt(3))) < .0001);

      await reset();
      const center = await dot(9);
      const a = await dot(7), b = await dot(8);
      const pixelsPerUnit = Math.hypot(a[0] - b[0], a[1] - b[1]) / 15;
      await tap([center[0] - 1.5 * pixelsPerUnit, center[1]]);
      await tap(midpoint(a, b));
      await value('Circle clearance', 7.5);

      await reset();
      await measureBy('Points').tap();
      const one = await dot(9), two = await dot(10);
      await tap(one);
      await tap(two);
      await value('Point distance', 5);
      const dragFrom = [two[0] - 45, two[1] - 48];
      await drag(dragFrom, 0, -49);
      await value('Horizontal distance', 3);
      await drag(dragFrom, 65, 0);
      await value('Vertical distance', 4);
      await adjust('vertical distance', '8');
      assert.deepEqual((await data())[4].origin.map(value => Number(value.toFixed(5))), [17, 5]);
      await value('Vertical distance', 8);

      await tool('Done').tap();
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 4, nodes: [{ id: 860, titleHtml: 'Empty map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Sketch dimensions.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 859);
      assert.deepEqual((await data())[4].origin.map(value => Number(value.toFixed(5))), [17, 5]);
      assert.deepEqual((await data())[0].size, [18, 20]);
      assert.deepEqual((await data())[1].path, corner);

      await page.evaluate(() => { nodes[0].bodyMode = 'view'; selectAndPan(nodes[0]); });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      await tool('Model tools').tap();
      await tool('Measure distance').click();
      await readDots();
      await drag(midpoint(await dot(0), await dot(1)), 0, 43);
      await value('Edge length', 18);
      assert.equal(await overlay.getByRole('button', { name: /^Edit edge length/i }).count(), 0);

      await tool('Done').tap();
      await editor.waitFor({ state: 'detached' });
      await page.evaluate(() => {
        nodes[0].bodyMode = 'working';
        nodes[0].canvasModels[0].model.solids[0].scale = [1.25, 1.5, 1];
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      await tool('Model tools').tap();
      await tool('Solids and coordinates').click();
      await tool('corner 1').click();
      await tool('Edit sketch').click();
      const stage = await surface.boundingBox();
      const scaledCorner = await editor.locator('[data-sketch-grip="0"]').evaluate(grip =>
        [parseFloat(grip.style.left), parseFloat(grip.style.top)]);
      await ruler.tap();
      await readDots();
      const projectedCorner = await dot(0);
      assert.ok(Math.abs(projectedCorner[0] - stage.x - scaledCorner[0]) < .01);
      assert.ok(Math.abs(projectedCorner[1] - stage.y - scaledCorner[1]) < .01);
      await drag(midpoint(projectedCorner, await dot(1)), 0, 35);
      await value('Edge length', 22.5);
    } finally {
      await page.close();
    }
  });

  test('the solid ruler snaps to visible edges and ignores empty face taps', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 }, isMobile: true,
      hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 861, titleHtml: 'Solid dimension ruler', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, name: 'Box', kind: 'box', size: [60, 35, 20], position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      await tool('Model tools').tap();
      await tool('Top').click();
      await tool('Sketch dimension').tap();
      const overlay = editor.locator('.modeling-dimension-overlay');
      const hover = overlay.locator('.hover-geometry');
      const selectedEdge = overlay.locator('.selected-geometry');
      const label = overlay.locator('[data-dimension]');
      const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
      const centerX = x + width / 2, centerY = y + height / 2;
      await page.touchscreen.tap(centerX - 15, centerY);
      await page.touchscreen.tap(centerX + 15, centerY);
      assert.equal(await label.isVisible(), false);
      assert.equal(await selectedEdge.count(), 0);

      for (let scan = y + 90; scan < centerY; scan += 12) {
        await page.mouse.move(centerX, scan);
        if (await hover.count()) break;
      }
      await hover.waitFor({ state: 'attached' });
      const [left, right] = (await hover.getAttribute('points')).split(' ').map(point => point.split(',').map(Number));
      const edgeY = y + (left[1] + right[1]) / 2;
      await page.touchscreen.tap(centerX, edgeY - 22);
      await selectedEdge.waitFor({ state: 'attached' });
      assert.equal(await selectedEdge.count(), 1);

      const client = await page.context().newCDPSession(page);
      await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: centerX, y: edgeY - 22 }] });
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: centerX, y: edgeY - 65 }] });
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await overlay.locator('[data-dimension="Edge length"]:visible').waitFor();
      assert.equal(Number(await label.getAttribute('data-value')), 60);
      const rulerInput = overlay.getByRole('textbox', { name: 'Dimension value' });
      const widthLabel = overlay.getByRole('button', { name: /Edit edge length/ });
      await widthLabel.click();
      await rulerInput.waitFor();
      await rulerInput.fill('7.2 cm');
      await rulerInput.press('Enter');
      const size = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids[0].size);
      assert.deepEqual(await size(), [72, 35, 20]);
      assert.equal(Number(await label.getAttribute('data-value')), 72);
      await page.touchscreen.tap(centerX, 2 * centerY - edgeY + 16);
      await overlay.locator('[data-dimension="Parallel spacing"]:visible').waitFor();
      assert.equal(Number(await label.getAttribute('data-value')), 35);
      assert.equal(await selectedEdge.count(), 2);
      await overlay.getByRole('button', { name: /Edit parallel spacing/ }).dblclick();
      await rulerInput.fill('46');
      await rulerInput.press('Enter');
      assert.deepEqual(await size(), [72, 46, 20]);
    } finally {
      await page.close();
    }
  });

  test('the angle ruler rotates the second solid about the extended intersection', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 640, height: 760 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const box = (id, name, position, size) => ({
          id, name, kind: 'box', position, size, rotation: [0, 0, 0], scale: [1, 1, 1]
        });
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 865, titleHtml: 'Angle ruler', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [
            box(1, 'Reference', [-20, -12, 0], [28, 6, 8]),
            box(2, 'Moving piece', [12, 10, 0], [6, 24, 8])
          ] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).click();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      await tool('Model tools').click();
      await tool('Top').click();
      await tool('Sketch dimension').click();
      const stage = await editor.locator('.modeling-stage canvas').boundingBox();
      const overlay = editor.locator('.modeling-dimension-overlay');
      const hover = overlay.locator('.hover-geometry');
      const label = overlay.locator('[data-dimension="Angle"]');
      const angleInput = overlay.getByRole('textbox', { name: 'Angle value' });
      const solids = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const [fixed, moving] = await solids();
      const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < .001, actual + ' ≈ ' + expected);
      const selectEdge = async (id, horizontal) => {
        const start = horizontal ? stage.height / 2 : stage.width / 2;
        const end = horizontal ? stage.height - 40 : stage.width - 30;
        for (let scan = start; scan < end; scan += 8) {
          const x = stage.x + (horizontal ? stage.width * .34 : scan);
          const y = stage.y + (horizontal ? scan : stage.height * .45);
          await page.mouse.move(x, y);
          if (!(await hover.count()) || !(await hover.getAttribute('data-dimension-target')).startsWith(id + ':')) continue;
          const [a, b] = (await hover.getAttribute('points')).split(' ').map(point => point.split(',').map(Number));
          if ((Math.abs(a[1] - b[1]) < Math.abs(a[0] - b[0])) !== horizontal) continue;
          await page.mouse.click(stage.x + (a[0] + b[0]) / 2, stage.y + (a[1] + b[1]) / 2);
          return;
        }
        assert.fail('Could not locate the edge of solid ' + id);
      };
      await selectEdge(1, true);
      await selectEdge(2, false);
      await label.waitFor();
      assert.equal(await overlay.locator('.edge-continuation').count(), 2);
      close(Number(await label.getAttribute('data-value')), 90);
      const edit = async (text, expected) => {
        await overlay.getByRole('button', { name: /Edit angle/ }).dblclick();
        await angleInput.fill(text);
        await angleInput.press('Enter');
        await angleInput.waitFor({ state: 'hidden' });
        close(Number(await label.getAttribute('data-value')), expected);
      };
      await edit('180', 180);
      const [still, aligned] = await solids();
      assert.deepEqual(still, fixed);
      assert.deepEqual(aligned.size, moving.size);
      assert.deepEqual(aligned.scale, moving.scale);
      close(aligned.position[0], 28);
      close(aligned.position[1], -12);
      close(aligned.position[2], moving.position[2]);
      close(aligned.rotation[2], -90);

      // The same virtual pivot stays available while the aligned edges are selected.
      await edit('110°', 110);
      const [reference, changed] = await solids();
      const rotation = -20 * Math.PI / 180;
      assert.deepEqual(reference, fixed);
      close(changed.position[0], 9 + 3 * Math.cos(rotation) - 19 * Math.sin(rotation));
      close(changed.position[1], -9 + 3 * Math.sin(rotation) + 19 * Math.cos(rotation));
      close(changed.rotation[2], -20);

      await tool('Undo').click();
      close((await solids())[1].rotation[2], -90);
      await tool('Redo').click();
      close((await solids())[1].rotation[2], -20);
    } finally {
      await page.close();
    }
  });

  test('the extrusion ruler drives scaled depth and the profile from two double-clicks', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 630, height: 810 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 862, titleHtml: 'Extrusion ruler', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, name: 'Panel', kind: 'extrusion', size: [20], position: [0, 0, 0], rotation: [0, 0, 0],
            scale: [1, 1, 1.5], reverse: true, start: 3,
            profile: [[-28, -16], [28, -16], [28, 16], [-28, 16]],
            sketch: { tool: 'center', origin: [0, 0], size: [56, 32], unit: 'cm',
              inputs: { origin: ['', ''], size: ['', ''] } }
          }] } }]
        }, { id: 863, parentId: 862, name: 'Depth', titleHtml: '45' }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).click();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const overlay = editor.locator('.modeling-dimension-overlay');
      const label = overlay.locator('[data-dimension]');
      const input = overlay.getByRole('textbox', { name: 'Dimension value' });
      const feature = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids[0]);
      const measureEdge = async (view, horizontal, amount) => {
        await tool('Model tools').click();
        await tool(view).click();
        await tool('Sketch dimension').click();
        const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
        const hover = overlay.locator('.hover-geometry');
        const centerX = x + width / 2, centerY = y + height / 2;
        const [min, max] = horizontal ? [y + 80, centerY] : [x + 28, centerX];
        for (let scan = min; scan < max; scan += 10) {
          if (horizontal) await page.mouse.move(centerX, scan);
          else await page.mouse.move(scan, centerY);
          if (await hover.count()) break;
        }
        await hover.waitFor({ state: 'attached' });
        const [from, to] = (await hover.getAttribute('points')).split(' ').map(point => point.split(',').map(Number));
        const edgeX = x + (from[0] + to[0]) / 2, edgeY = y + (from[1] + to[1]) / 2;
        await page.mouse.move(edgeX, edgeY);
        await page.mouse.down();
        await page.mouse.move(edgeX - (horizontal ? 0 : 42), edgeY - (horizontal ? 42 : 0));
        await page.mouse.up();
        await overlay.locator('[data-dimension="Edge length"]:visible').waitFor();
        assert.ok(Math.abs(Number(await label.getAttribute('data-value')) - amount) < .001);
      };
      const edit = async text => {
        await overlay.getByRole('button', { name: /Edit edge length/ }).dblclick();
        await input.fill(text);
        await input.press('Enter');
        await input.waitFor({ state: 'hidden' });
      };
      await measureEdge('Front', false, 30);
      await edit('=$Depth');
      const deep = await feature();
      assert.deepEqual(deep.size, [30]);
      assert.equal(deep.start, 3);
      assert.equal(deep.reverse, true);
      assert.match(deep.sketch.inputs.depth, /\$Depth/);

      await measureEdge('Top', true, 56);
      await edit('64 mm');
      const wide = await feature();
      assert.deepEqual(wide.size, [30]);
      assert.deepEqual(wide.sketch.size, [64, 32]);
      assert.deepEqual(wide.profile[0], [-32, -16]);
      assert.equal(wide.sketch.inputs.depth, deep.sketch.inputs.depth);
      await tool('Undo').click();
      assert.deepEqual((await feature()).sketch.size, [56, 32]);
      await tool('Redo').click();
      assert.deepEqual((await feature()).sketch.size, [64, 32]);
      await tool('Done').click();
      await editor.waitFor({ state: 'detached' });
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 4, nodes: [{ id: 864, titleHtml: 'Empty map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').click();
      await page.getByRole('button', { name: 'Import JMM' }).click();
      await (await chooser).setFiles({ name: 'Extrusion ruler.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 862);
      const reopened = await feature();
      assert.deepEqual(reopened.size, [30]);
      assert.deepEqual(reopened.sketch.size, [64, 32]);
      assert.match(reopened.sketch.inputs.depth, /\$Depth/);
    } finally {
      await page.close();
    }
  });

  test('a circle on the isometric grid can be pulled along its normal and extruded at an exact depth', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 866, titleHtml: 'Pull a circle', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const surface = editor.locator('.modeling-stage canvas');
      const model = () => page.evaluate(() => nodes[0].canvasModels?.[0]?.model.solids ?? []);
      await tool('Sketch options').tap();
      await tool('Circle').tap();
      assert.equal(await surface.getAttribute('data-sketch-view'), 'orbit');
      const stage = await surface.boundingBox();
      await page.touchscreen.tap(stage.x + stage.width / 2, stage.y + stage.height / 2);
      await page.touchscreen.tap(stage.x + stage.width / 2 + 54, stage.y + stage.height / 2);
      const radius = Number.parseFloat((await tool('Sketch radius').textContent()).replace(/^R /, ''));
      assert.ok(radius > 1);
      await tool('Top view').tap();
      assert.equal(await surface.getAttribute('data-sketch-view'), 'top');
      assert.equal(Number.parseFloat((await tool('Sketch radius').textContent()).replace(/^R /, '')), radius);
      await tool('Top view').tap();
      assert.equal(await surface.getAttribute('data-sketch-view'), 'orbit');

      await tool('Extrude profile').tap();
      assert.equal(await surface.getAttribute('data-sketch-view'), 'orbit');
      const overlay = editor.locator('.modeling-extrusion-overlay');
      const measure = overlay.getByRole('button', { name: /Edit extrusion depth/ });
      assert.equal(await measure.textContent(), '10 mm');
      const points = raw => raw.split(' ').map(point => point.split(',').map(Number));
      const arrow = async () => points(await overlay.locator('.extrusion-axis').getAttribute('points'));
      const [base, end] = await arrow();
      const [tip, wingA, wingB] = points(await overlay.locator('polygon.extrusion-tip').getAttribute('points'));
      assert.deepEqual(tip, end, 'The arrowhead ends on the extrusion axis');
      const direction = end.map((value, i) => value - base[i]);
      const extent = Math.hypot(...direction);
      const along = direction.map(value => value / extent);
      const distanceAlong = (first, second) => first.reduce((distance, value, i) => distance + (second[i] - value) * along[i], 0);
      assert.ok(distanceAlong(wingA, tip) > 10 && distanceAlong(wingB, tip) > 10, 'The arrowhead points along the surface normal');
      const labelCenter = async () => {
        const { x, y, width, height } = await measure.boundingBox();
        return [x + width / 2, y + height / 2];
      };
      const labelBefore = await labelCenter();
      const client = await page.context().newCDPSession(page);
      const extrusionStage = await surface.boundingBox();
      const [x, y] = [extrusionStage.x + end[0], extrusionStage.y + end[1]];
      await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{
        x: x + 75 * direction[0] / extent, y: y + 75 * direction[1] / extent
      }] });
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.ok(Number.parseFloat(await measure.textContent()) > 10);
      const [movedBase, movedTip] = await arrow();
      const movement = distanceAlong(base, movedBase);
      assert.ok(movement > 20, 'The arrow follows the moving face');
      assert.ok(Math.abs((movedBase[0] - base[0]) * along[1] - (movedBase[1] - base[1]) * along[0]) < 1,
        'The moving face and arrow follow the same projected normal');
      assert.ok(Math.abs(distanceAlong(labelBefore, await labelCenter()) - distanceAlong(end, movedTip)) < 3,
        'The editable label moves with the arrow tip');
      assert.deepEqual(await model(), []);

      const value = await measure.boundingBox();
      await page.touchscreen.tap(value.x + value.width / 2, value.y + value.height / 2);
      await page.touchscreen.tap(value.x + value.width / 2, value.y + value.height / 2);
      const input = overlay.getByRole('textbox', { name: 'Extrusion depth', exact: true });
      await input.fill('2.3 cm');
      await input.press('Enter');
      assert.equal(await measure.textContent(), '23 mm');
      await tool('Apply extrusion').tap();
      await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      const [solid] = await model();
      assert.equal(solid.kind, 'extrusion');
      assert.deepEqual(solid.size, [23]);
      assert.equal(solid.sketch.inputs.depth, '2.3 cm');
      assert.ok(Math.abs(solid.sketch.size[0] - 2 * radius) < .01);
    } finally {
      await page.close();
    }
  });

  test('the shell floor can be selected and sketched on through its cutter guide', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const pose = { rotation: [0, 0, 0], scale: [1, 1, 1] };
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 873, titleHtml: 'Open shell', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [
            { ...pose, id: 1, kind: 'box', name: 'Shell', size: [48, 38, 24], position: [0, 0, 0] },
            { ...pose, id: 2, kind: 'box', name: 'Hollowing box', size: [36, 26, 20], position: [0, 0, 4], cutTarget: 1 }
          ] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const surface = editor.locator('.modeling-stage canvas');
      const selectCutter = async () => {
        await tool('Model tools').tap();
        await tool('Top').tap();
        await tool('Model tools').tap();
        await tool('Solids and coordinates').tap();
        await tool('Hollowing box').tap();
        assert.equal(await tool('Hollowing box').getAttribute('aria-pressed'), 'true');
        await tool('Model tools').tap();
        await editor.locator('.modeling-sheet').getByRole('button', { name: 'Close', exact: true }).tap();
      };
      const tapCenter = async (dx = 0, dy = 0) => {
        const { x, y, width, height } = await surface.boundingBox();
        await page.touchscreen.tap(x + width / 2 + dx, y + height / 2 + dy);
      };
      const saveOnFloor = async () => {
        await tool('Top view').waitFor();
        await tool('Sketch options').tap();
        await tool('Circle').tap();
        await tapCenter();
        await tapCenter(24);
        await tool('Save sketch').tap();
        const sketch = await page.evaluate(() => nodes[0].canvasModels[0].model.solids.at(-1));
        assert.equal(sketch.kind, 'sketch');
        assert.equal(sketch.anchor.id, 1, 'The sketch belongs to the shell');
        assert.ok(Math.abs(sketch.position[2] - (-6)) < .001, 'The sketch is on the cavity floor');
      };

      await selectCutter();
      await tool('Pointer').tap();
      await tapCenter();
      await tapCenter();
      await editor.getByText('Face selected. Choose Sketch to draw.', { exact: true }).waitFor();
      await tool('Sketch').tap();
      await saveOnFloor();

      await selectCutter();
      await tool('Sketch options').tap();
      await tool('Pick face').tap();
      await tapCenter(24, -10);
      await saveOnFloor();
    } finally {
      await page.close();
    }
  });

  test('Extrude pushes and pulls the shell floor with an editable cavity depth', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const overlay = editor.locator('.modeling-extrusion-overlay');
      const value = overlay.getByRole('button', { name: /Edit cavity depth/ });
      const features = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      async function pickFloor() {
        await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
        await tool('Model tools').tap();
        await tool('Top').tap();
        await tool('Extrude profile').tap();
        const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
        await page.touchscreen.tap(x + width / 2, y + height / 2);
        await value.waitFor();
      }

      for (const kind of ['box', 'extrusion']) {
        await page.evaluate(kind => {
          const pose = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
          const cutter = kind === 'box' ? { position: [0, 0, 4], size: [36, 26, 20] } : {
            start: -6, size: [20], profile: [[-18,-13],[18,-13],[18,13],[-18,13]],
            sketch: { tool: 'center', origin: [0, 0], size: [36, 26], unit: 'mm',
              inputs: { origin: ['0','0'], size: ['36','26'], start: '-6', depth: '20' } }
          };
          loadJsonData({ schemaVersion: 7, nodes: [{
            id: 874, titleHtml: 'Adjust the cavity floor', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
            canvasModels: [{ id: 1, model: { solids: [
              { ...pose, id: 1, kind: 'box', name: 'Shell', size: [48, 38, 24] },
              { ...pose, ...cutter, id: 2, kind, name: 'Cutter', cutTarget: 1 }
            ] } }]
          }] });
          selectAndPan(nodes[0]);
        }, kind);
        const original = await features();
        await pickFloor();
        assert.equal(await value.textContent(), '18 mm', 'Depth starts at the rim of the shell');
        if (kind === 'box') {
          const client = await page.context().newCDPSession(page);
          async function dragHandle(dy) {
            const handle = await overlay.locator('.extrusion-tip').boundingBox();
            const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
            await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + dy }] });
            await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          }
          await dragHandle(12);
          assert.ok(Number.parseFloat(await value.textContent()) > 18);
          await dragHandle(-32);
          assert.ok(Number.parseFloat(await value.textContent()) < 18);
          assert.deepEqual(await features(), original, 'Dragging only previews the cut');
        }
        await value.tap();
        const depth = overlay.getByRole('textbox', { name: 'Cavity depth', exact: true });
        await depth.fill('24 mm');
        await depth.press('Enter');
        assert.equal(await depth.getAttribute('aria-invalid'), 'true', 'The depth must keep a floor');
        await depth.fill('1.5 cm');
        await depth.press('Enter');
        assert.equal(await value.textContent(), '15 mm');
        await tool('Apply shape').tap();
        const [shell, cutter] = await features();
        assert.deepEqual(shell, original[0]);
        assert.equal(cutter.cutTarget, shell.id);
        if (kind === 'box') {
          assert.deepEqual(cutter.size.slice(0, 2), [36, 26]);
          assert.ok(Math.abs(cutter.size[2] - 17) < 1e-6);
          assert.ok(Math.abs(cutter.position[2] - 5.5) < 1e-6);
          assert.ok(Math.abs(cutter.position[2] + cutter.size[2] / 2 - 14) < 1e-6);
        } else {
          assert.ok(Math.abs(cutter.size[0] - 17) < 1e-6);
          assert.ok(Math.abs(cutter.start - (-3)) < 1e-6);
          assert.ok(Math.abs(cutter.start + cutter.size[0] - 14) < 1e-6);
          assert.ok(Math.abs(Number.parseFloat(cutter.sketch.inputs.depth) - 17) < 1e-6);
        }
        await tool('Undo').tap();
        assert.deepEqual(await features(), original);
        await tool('Redo').tap();
        assert.deepEqual(await features(), [shell, cutter]);
        await tool('Done').tap();
        await editor.waitFor({ state: 'detached' });
        await pickFloor();
        assert.equal(await value.textContent(), '15 mm');
        await tool('Cancel shaping').tap();
        await tool('Done').tap();
        await editor.waitFor({ state: 'detached' });
      }
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 7, nodes: [{ id: 875, titleHtml: 'Empty map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Cavity depth.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 874);
      await page.evaluate(() => selectAndPan(nodes[0]));
      await pickFloor();
      assert.equal(await value.textContent(), '15 mm');
    } finally {
      await page.close();
    }
  });

  test('Extrude adjusts an inside wall with an editable thickness and keeps the shell fixed', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const surface = editor.locator('.modeling-stage canvas');
      const overlay = editor.locator('.modeling-extrusion-overlay');
      const value = overlay.getByRole('button', { name: /Edit wall thickness/ });
      const features = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≈ ${expected}`);

      async function pickWall() {
        await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
        await tool('Extrude profile').tap();
        const { x, y, width, height } = await surface.boundingBox();
        await page.touchscreen.tap(x + width / 2, y + height / 2 - width * .19);
        await value.waitFor();
      }

      for (const kind of ['box', 'extrusion']) {
        await page.evaluate(kind => {
          const pose = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
          const cutter = kind === 'box' ? { position: [0, 0, 4], size: [36, 26, 20] } : {
            start: -6, size: [20], profile: [[-18,-13],[18,-13],[18,13],[-18,13]],
            sketch: { tool: 'center', origin: [0, 0], size: [36, 26], unit: 'mm',
              inputs: { origin: ['0','0'], size: ['36','26'], start: '-6', depth: '20' } }
          };
          loadJsonData({ schemaVersion: 7, nodes: [{
            id: 876, titleHtml: 'Adjust the inside wall', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
            modelNodeView: { direction: [1 / Math.sqrt(5), 0, 2 / Math.sqrt(5)], roll: 0 },
            canvasModels: [{ id: 1, model: { solids: [
              { ...pose, id: 1, kind: 'box', name: 'Shell', size: [48, 38, 24] },
              { ...pose, ...cutter, id: 2, kind, name: 'Cutter', cutTarget: 1 }
            ] } }]
          }] });
          selectAndPan(nodes[0]);
        }, kind);
        const original = await features();
        await pickWall();
        assert.equal(await value.textContent(), '6 mm');

        if (kind === 'box') {
          const client = await page.context().newCDPSession(page);
          async function dragHandle(pixels) {
            const [base, tip] = (await overlay.locator('.extrusion-axis').getAttribute('points'))
              .split(' ').map(point => point.split(',').map(Number));
            const [dx, dy] = tip.map((value, i) => value - base[i]);
            const extent = Math.hypot(dx, dy);
            const { x, y } = await surface.boundingBox();
            const start = { x: x + tip[0], y: y + tip[1] };
            await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
            await client.send('Input.dispatchTouchEvent', { type: 'touchMove',
              touchPoints: [{ x: start.x + pixels * dx / extent, y: start.y + pixels * dy / extent }] });
            await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          }
          await dragHandle(11);
          assert.ok(Number.parseFloat(await value.textContent()) > 6, 'Drag into the cavity to thicken the wall');
          await dragHandle(-26);
          assert.ok(Number.parseFloat(await value.textContent()) < 6, 'Drag outward to thin the wall');
          assert.deepEqual(await features(), original);
        }

        await value.tap();
        const thickness = overlay.getByRole('textbox', { name: 'Wall thickness', exact: true });
        await thickness.fill('0 mm');
        await thickness.press('Enter');
        assert.equal(await thickness.getAttribute('aria-invalid'), 'true');
        await thickness.fill('0.9 cm');
        await thickness.press('Enter');
        assert.equal(await value.textContent(), '9 mm');
        await tool('Apply shape').tap();
        const [shell, cutter] = await features();
        assert.deepEqual(shell, original[0]);
        assert.equal(cutter.cutTarget, shell.id);
        if (kind === 'box') {
          near(cutter.size[0], 33);
          near(cutter.position[0] - cutter.size[0] / 2, -15);
          near(cutter.position[0] + cutter.size[0] / 2, 18);
          assert.deepEqual(cutter.position.slice(1), original[1].position.slice(1));
          assert.deepEqual(cutter.size.slice(1), original[1].size.slice(1));
        } else {
          near(cutter.profile[0][0], -15);
          near(cutter.profile[1][0], 18);
          near(cutter.sketch.origin[0], 1.5);
          near(cutter.sketch.size[0], 33);
          assert.equal(cutter.start, original[1].start);
          assert.deepEqual(cutter.size, original[1].size);
        }
        await tool('Undo').tap();
        assert.deepEqual(await features(), original);
        await tool('Redo').tap();
        assert.deepEqual(await features(), [shell, cutter]);
        await tool('Done').tap();
        await editor.waitFor({ state: 'detached' });
      }
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 7, nodes: [{ id: 877, titleHtml: 'Empty map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Wall thickness.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 876);
      await page.evaluate(() => selectAndPan(nodes[0]));
      await pickWall();
      assert.equal(await value.textContent(), '9 mm');
      await tool('Cancel shaping').tap();
      await tool('Model tools').tap();
      await tool('Top').tap();
      const { x, y, width, height } = await surface.boundingBox();
      await tool('Pointer').tap();
      await tool('Extrude profile').tap();
      await page.touchscreen.tap(x + width / 2, y + height / 2);
      assert.equal(await overlay.getByRole('button', { name: /Edit cavity depth/ }).textContent(), '18 mm');
    } finally {
      await page.close();
    }
  });

  test('Extrude sets all four inside walls to one thickness with a single edit', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const overlay = editor.locator('.modeling-extrusion-overlay');
      const value = overlay.getByRole('button', { name: /Edit wall thickness/ });
      const features = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≈ ${expected}`);

      async function pickWall() {
        await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
        await tool('Extrude profile').tap();
        const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
        await page.touchscreen.tap(x + width / 2, y + height / 2 - width * .17);
        await value.waitFor();
      }

      for (const kind of ['box', 'extrusion']) {
        await page.evaluate(kind => {
          const pose = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
          const cutter = kind === 'box' ? { position: [2, 1, 4], size: [36, 26, 20] } : {
            start: -6, size: [20], profile: [[-16,-12],[20,-12],[20,14],[-16,14]],
            sketch: { tool: 'center', origin: [2, 1], size: [36, 26], unit: 'mm',
              inputs: { origin: ['2','1'], size: ['36','26'], start: '-6', depth: '20' } }
          };
          loadJsonData({ schemaVersion: 7, nodes: [{
            id: 878, titleHtml: 'Equal cavity walls', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
            modelNodeView: { direction: [1 / Math.sqrt(5), 0, 2 / Math.sqrt(5)], roll: 0 },
            canvasModels: [{ id: 1, model: { solids: [
              { ...pose, id: 1, kind: 'box', name: 'Shell', size: [48, 38, 24] },
              { ...pose, ...cutter, id: 2, kind, name: 'Cutter', cutTarget: 1 }
            ] } }]
          }] });
          selectAndPan(nodes[0]);
        }, kind);
        const original = await features();
        await pickWall();
        assert.equal(await value.textContent(), '8 mm');
        const walls = tool('All four walls');
        assert.equal(await walls.getAttribute('aria-pressed'), 'false');
        await walls.tap();
        assert.equal(await walls.getAttribute('aria-pressed'), 'true');
        assert.equal(await value.textContent(), 'Mixed');
        assert.equal(await tool('Apply shape').isDisabled(), true);
        assert.deepEqual(await features(), original);
        await walls.tap();
        assert.equal(await value.textContent(), '8 mm');
        await walls.tap();
        await value.tap();
        const thickness = overlay.getByRole('textbox', { name: 'Wall thickness', exact: true });
        assert.equal(await thickness.inputValue(), '');
        await thickness.fill('19 mm');
        await thickness.press('Enter');
        assert.equal(await thickness.getAttribute('aria-invalid'), 'true');
        await thickness.fill('0.9 cm');
        await thickness.press('Enter');
        assert.equal(await value.textContent(), '9 mm');
        assert.deepEqual(await features(), original);
        await tool('Apply shape').tap();

        const [shell, cutter] = await features();
        assert.deepEqual(shell, original[0]);
        assert.equal(cutter.cutTarget, shell.id);
        if (kind === 'box') {
          near(cutter.position[0], 0);
          near(cutter.position[1], 0);
          near(cutter.size[0], 30);
          near(cutter.size[1], 20);
          assert.equal(cutter.position[2], original[1].position[2]);
          assert.equal(cutter.size[2], original[1].size[2]);
        } else {
          assert.deepEqual(cutter.profile.map(point => point.map(Math.round)), [[-15,-10],[15,-10],[15,10],[-15,10]]);
          near(cutter.sketch.origin[0], 0);
          near(cutter.sketch.origin[1], 0);
          near(cutter.sketch.size[0], 30);
          near(cutter.sketch.size[1], 20);
          assert.equal(cutter.start, original[1].start);
          assert.deepEqual(cutter.size, original[1].size);
        }
        await tool('Undo').tap();
        assert.deepEqual(await features(), original);
        await tool('Redo').tap();
        assert.deepEqual(await features(), [shell, cutter]);
        await tool('Done').tap();
        await editor.waitFor({ state: 'detached' });
      }

      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 7, nodes: [{ id: 879, titleHtml: 'Empty map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Equal cavity walls.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 878);
      await page.evaluate(() => selectAndPan(nodes[0]));
      await pickWall();
      await tool('All four walls').tap();
      assert.equal(await value.textContent(), '9 mm');
    } finally {
      await page.close();
    }
  });

  test('pushing a profile into a face creates an editable blind cut', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 460, height: 860 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 869, titleHtml: 'Push into a face', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, name: 'Stock', kind: 'box', size: [50, 38, 20], position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const surface = editor.locator('.modeling-stage canvas');
      const overlay = editor.locator('.modeling-extrusion-overlay');
      const features = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const points = raw => raw.split(' ').map(point => point.split(',').map(Number));
      await tool('Model tools').tap();
      await tool('Top').tap();
      await tool('Sketch options').tap();
      await tool('Centered rectangle').tap();
      await tool('Sketch options').tap();
      await tool('Pick face').tap();
      const stage = await surface.boundingBox();
      const cx = stage.x + stage.width / 2, cy = stage.y + stage.height / 2;
      await page.touchscreen.tap(cx, cy);
      await tool('Top view').waitFor();
      await page.touchscreen.tap(cx, cy);
      await page.touchscreen.tap(cx + 43, cy - 35);
      await tool('Extrude profile').tap();
      assert.equal(await overlay.getAttribute('data-operation'), 'add');

      const [base, end] = points(await overlay.locator('.extrusion-axis').getAttribute('points'));
      const [dx, dy] = end.map((value, i) => value - base[i]);
      const extent = Math.hypot(dx, dy);
      const profile = points(await overlay.locator('polygon.extrusion-hit').first().getAttribute('points'));
      const [px, py] = [0, 1].map(i => profile.reduce((sum, point) => sum + point[i], 0) / profile.length);
      const { x: stageX, y: stageY } = await surface.boundingBox();
      const x = stageX + px, y = stageY + py;
      const touch = await page.context().newCDPSession(page);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: x - 54 * dx / extent, y: y - 54 * dy / extent }]
      });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await overlay.getByRole('button', { name: 'Cut', exact: true, pressed: true }).waitFor();
      const [cutBase, cutEnd] = points(await overlay.locator('.extrusion-axis').getAttribute('points'));
      assert.ok((cutEnd[0] - cutBase[0]) * dx + (cutEnd[1] - cutBase[1]) * dy < 0,
        'The arrow reverses to point into the cut');
      const readout = overlay.getByRole('button', { name: /Edit cut depth/ });
      assert.ok(Number.parseFloat(await readout.textContent()) > 0);
      assert.equal((await features()).length, 1);
      await readout.tap();
      const cutInput = overlay.getByRole('textbox', { name: 'Cut depth', exact: true });
      await cutInput.fill('6 mm');
      await cutInput.press('Enter');
      assert.equal(await readout.textContent(), '6 mm');
      await tool('Apply cut').tap();
      await editor.getByText('Cutter added.', { exact: true }).waitFor();
      const [stock, cutter] = await features();
      assert.deepEqual(stock.size, [50, 38, 20]);
      assert.deepEqual(cutter.size, [6]);
      assert.equal(cutter.anchor.id, stock.id);
      assert.equal(cutter.cutTarget, stock.id);
      assert.equal(cutter.reverse, true);

      await tool('Model tools').tap();
      await tool('Front').tap();
      await tool('Model tools').tap();
      await editor.locator('.modeling-sheet').getByRole('button', { name: 'Wireframe', exact: true }).tap();
      await tool('Sketch dimension').tap();
      const ruler = editor.locator('.modeling-dimension-overlay');
      const hover = ruler.locator('.hover-geometry[data-dimension-target^="1:solid-edge-"]');
      let wall;
      for (let y = cy - 22; y > cy - 108 && !wall; y -= 9) {
        for (let x = cx - 94; x < cx + 94; x += 8) {
          await page.mouse.move(x, y);
          if (!await hover.count()) continue;
          const [a, b] = points(await hover.getAttribute('points'));
          const height = Math.abs(a[1] - b[1]);
          if (height > 5 && height < stage.height * .18 && Math.abs(a[0] - b[0]) < 1) {
            wall = [stage.x + (a[0] + b[0]) / 2, stage.y + (a[1] + b[1]) / 2];
            break;
          }
        }
      }
      assert.ok(wall, 'Locate a vertical wall of the finished pocket');
      await page.mouse.move(...wall);
      await page.mouse.down();
      await page.mouse.move(wall[0] + 48, wall[1]);
      await page.mouse.up();
      const length = ruler.getByRole('button', { name: /Edit edge length/ });
      assert.equal(Number.parseFloat(await length.textContent()), 6);
      await length.click();
      const distance = ruler.getByRole('textbox', { name: 'Dimension value', exact: true });
      await distance.fill('8');
      await distance.press('Enter');
      assert.deepEqual((await features())[1].size, [8]);
      assert.deepEqual((await features())[0].size, [50, 38, 20]);
      await tool('Undo').tap();
      assert.deepEqual((await features())[1].size, [6]);
      await tool('Redo').tap();
      assert.deepEqual((await features())[1].size, [8]);
    } finally {
      await page.close();
    }
  });

  test('additional 3D shapes and formula text labels extrude and reopen offline', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 9, name: 'Sketch shapes', nodes: [
          { id: 970, titleHtml: 'Sketch shapes', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252 },
          { id: 971, parentId: 970, titleHtml: '6', name: 'TileSides' },
          { id: 972, parentId: 970, titleHtml: 'OB', name: 'Marking' }
        ] });
        selectAndPan(nodes[0]);
      });
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const sheet = editor.locator('.modeling-sheet');
      const field = name => sheet.getByLabel(name, { exact: true });
      const choose = async name => {
        await tool('Sketch options').tap();
        await tool(name).tap();
      };
      const tap = async (u = 0, v = 0) => {
        const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
        await page.touchscreen.tap(x + width / 2 + u, y + height / 2 + v);
      };
      const extrude = async (method = 'linear') => {
        await openExtrusionOptions(editor, 'tap');
        if (method === 'revolve') {
          await sheet.getByLabel('Extrusion type').selectOption('revolve');
          await sheet.getByLabel('Rotation axis').selectOption('edge:1');
        } else await field('Depth').fill('4');
        await tool('Extrude').tap();
        await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      };
      const data = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      await open();
      await choose('Ellipse');
      await faceSketchPlane(editor);
      await tap();
      await tap(46, 28);
      assert.ok(await tool('Sketch width').isVisible());
      await extrude();
      assert.notEqual((await data())[0].sketch.size[0], (await data())[0].sketch.size[1]);

      for (const [name, input, inside] of [
        ['Inscribed polygon', '$TileSides', true], ['Circumscribed polygon', '5', false]
      ]) {
        await choose(name);
        await faceSketchPlane(editor);
        await tap();
        await tap(43, 0);
        await tool('Sketch options').tap();
        await tool('Polygon settings').tap();
        await field('Sides').fill(input);
        await tool('Apply polygon settings').tap();
        await extrude();
        const { profile, sketch } = (await data()).at(-1);
        const [a, b] = profile;
        const point = inside ? a : a.map((value, i) => (value + b[i]) / 2);
        assert.equal(profile.length, inside ? 6 : 5);
        assert.ok(Math.abs(Math.hypot(point[0] - sketch.origin[0], point[1] - sketch.origin[1]) - sketch.size[0] / 2) < 1e-6);
      }

      await choose('Center point arc');
      await faceSketchPlane(editor);
      await tap();
      await tap(0, -42);
      await tap(0, 42);
      await tool('Sketch options').tap();
      await tool('Close with line').tap();
      await extrude('revolve');
      const revolved = (await data()).at(-1);
      assert.equal(revolved.sketch.path.segments[0].kind, 'centerArc');
      assert.equal(revolved.revolve.axis, 'edge:1');

      await choose('Text label');
      await tool('Sketch options').tap();
      await tool('Pick face').tap();
      await tap();
      await faceSketchPlane(editor);
      await tap();
      const label = field('Label text');
      await label.fill('$Mark');
      const suggestion = editor.getByRole('option', { name: '$Marking', exact: true });
      await suggestion.tap();
      assert.equal(await label.inputValue(), '$Marking');
      await label.fill('=LET($labelText, CONCAT($Marking," 8"))');
      await field('Letter height').fill('8');
      await tool('Apply label').tap();
      await tool('Save sketch').tap();
      assert.equal((await data()).at(-1).kind, 'sketch');
      await extrude();
      const text = (await data()).at(-1);
      assert.equal(text.sketch.text, 'OB 8');
      assert.ok(text.anchor?.id);
      await tool('Done').tap();

      await page.evaluate(() => {
        nodes[1].titleHtml = '7';
        nodes[2].titleHtml = 'BBB';
        renderMapLayout(true, true);
      });
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 9, nodes: [{ id: 975, titleHtml: 'Empty test map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Sketch shapes.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 970);
      assert.equal(await page.evaluate(() => evalFormula('$labelText', namedFormulaNodes(nodes), nodes[0])), 'BBB 8');

      await page.evaluate(() => selectAndPan(nodes[0]));
      await open();
      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      const polygon = (await data())[1];
      await editor.locator('[data-feature-id="' + polygon.id + '"]').getByRole('button', { name: polygon.name, exact: true }).tap();
      const details = await editor.locator('.modeling-panel p').filter({ hasText: 'Volume' }).first().textContent();
      const expected = 7 / 2 * (polygon.sketch.size[0] / 2) ** 2 * Math.sin(2 * Math.PI / 7) * polygon.size[0];
      assert.ok(Math.abs(Number(details.match(/Volume ([\d,.]+)/)[1].replaceAll(',', '')) - expected) < .001);
      await tool(text.name).tap();
      await tool('Edit sketch').tap();
      assert.equal(await field('Label text').inputValue(), '=LET($labelText, CONCAT($Marking," 8"))');
      await tool('Apply label').tap();
      await tool('Done').tap();
      assert.equal((await data()).at(-1).sketch.text, 'BBB 8');
    } finally {
      await page.close();
    }
  });

  test('line arc and spline sketches make revolves and circle sweeps and survive a JMM round trip', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 4, name: 'Profile construction', nodes: [
          { id: 848, titleHtml: 'Profile construction', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252 }
        ] });
        selectAndPan(nodes[0]);
      });
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const sheet = editor.locator('.modeling-sheet');
      const chooseSketch = async name => {
        await tool('Sketch options').tap();
        await tool(name).tap();
      };
      const tap = async (u, v) => {
        const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
        await page.touchscreen.tap(x + width / 2 + u, y + height / 2 + v);
      };
      const form = async method => {
        await openExtrusionOptions(editor, 'tap');
        await sheet.getByLabel('Extrusion type').selectOption(method);
      };
      const submit = async () => {
        await tool('Extrude').tap();
        await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      };
      const data = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      await open();
      await tool('Model tools').tap();
      await tool('Top').tap();
      await chooseSketch('Arc');
      await tap(0, -62);
      await tap(62, 0);
      await tap(0, 62);
      await chooseSketch('Line');
      await tap(0, -62);
      await form('revolve');
      await sheet.getByLabel('Rotation axis').selectOption('edge:1');
      await submit();
      const [sphere] = await data();
      assert.deepEqual(sphere.sketch.path.segments.map(segment => segment.kind), ['arc', 'line']);
      assert.deepEqual([sphere.revolve.start, sphere.revolve.stop], [0, 360]);

      await chooseSketch('Line');
      await tap(-36, 36);
      await tap(34, 36);
      await tap(-36, -66);
      await tap(-36, 36);
      await form('revolve');
      await sheet.getByLabel('Rotation axis').selectOption('edge:2');
      await sheet.getByLabel('Start angle', { exact: true }).fill('25');
      await sheet.getByLabel('Stop angle', { exact: true }).fill('=25+180');
      await submit();
      const cone = (await data())[1];
      assert.equal(cone.revolve.axis, 'edge:2');
      assert.deepEqual([cone.revolve.start, cone.revolve.stop], [25, 205]);
      assert.equal(cone.revolve.inputs.stop, '=25+180');

      await chooseSketch('Circle');
      await tap(0, 0);
      await tap(16, 0);
      await form('sweep');
      await tool('Path plane U').tap();
      await faceSketchPlane(editor);
      await tap(0, -50);
      await chooseSketch('Spline');
      await tap(0, -74);
      await tap(34, -92);
      await tap(62, -102);
      await tool('Use path').tap();
      await sheet.getByText('Path ready.', { exact: true }).waitFor();
      await submit();
      const [, , circle, path, tube] = await data();
      assert.equal(circle.kind, 'sketch');
      assert.equal(circle.sketch.tool, 'circle');
      assert.equal(path.kind, 'sketch');
      assert.deepEqual(path.sketch.path.segments.map(segment => segment.kind), ['line', 'spline']);
      assert.deepEqual(tube.sweep, { profileId: circle.id, pathId: path.id });

      await tool('Done').tap();
      const before = JSON.parse(JSON.stringify(await data()));
      assert.equal(await page.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content).schemaVersion), 7);
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 4, nodes: [{ id: 849, titleHtml: 'Empty test map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Profile construction.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 848 && nodes[0]?.canvasModels[0]?.model.solids.length === 5);
      assert.deepEqual(JSON.parse(JSON.stringify(await data())), before);
      await page.locator('.model-node-view img').tap();
      await open();
      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      await tool('Sweep').tap();
      assert.equal(await tool('Edit path').isVisible(), true);
      await tool('Edit circle').tap();
      await tool('Sketch radius').tap();
      const radiusInput = editor.getByRole('textbox', { name: 'Radius on sketch', exact: true });
      await radiusInput.fill(String(circle.sketch.size[0]));
      await radiusInput.press('Enter');
      await tool('Save sketch').tap();
      const edited = await data();
      assert.equal(edited[2].sketch.size[0], circle.sketch.size[0] * 2);
      assert.deepEqual(edited[4].sweep, tube.sweep);
    } finally {
      await page.close();
    }
  });

  test('flat circle and path sketches stay on their planes and update a linked sweep after reopening', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(14000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 5, name: 'Flat sketches', nodes: [
          { id: 851, titleHtml: 'Flat sketches', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252 }
        ] });
        selectAndPan(nodes[0]);
      });
      const preview = page.locator('.model-node-view');
      const open = () => preview.getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const sheet = editor.locator('.modeling-sheet');
      const data = () => page.evaluate(() => JSON.parse(JSON.stringify(nodes[0].canvasModels[0].model.solids)));
      const tap = async (u, v) => {
        const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
        await page.touchscreen.tap(x + width / 2 + u, y + height / 2 + v);
      };
      await open();
      await tool('Model tools').tap();
      await tool('Top').tap();
      await tool('Sketch options').tap();
      await tool('Circle').tap();
      await tap(0, 0);
      await tap(28, 0);
      await tool('Save sketch').tap();
      const [circle] = await data();
      assert.equal(circle.kind, 'sketch');
      assert.equal(circle.sketch.tool, 'circle');
      assert.ok(circle.sketch.size[0] > 0);
      await openExtrusionOptions(editor, 'tap');
      await sheet.getByLabel('Extrusion type').selectOption('sweep');
      await tool('Path plane U').tap();
      await faceSketchPlane(editor);
      await tool('Save path').waitFor({ state: 'hidden' });
      await tap(0, -52);
      await tool('Sketch options').tap();
      await tool('Spline').tap();
      await tap(0, -74);
      await tap(32, -91);
      await tap(55, -103);
      await tool('Save path').tap();
      const flat = await data();
      assert.deepEqual(flat[0], circle);
      assert.equal(flat[1].kind, 'sketch');
      assert.deepEqual(flat[1].rotation, [90, 0, 0]);
      assert.deepEqual(flat[1].sketch.path.segments.map(segment => segment.kind), ['line', 'spline']);
      assert.equal(flat[1].sketch.path.closed, false);
      await tool('Done').tap();
      const image = preview.getByRole('img', { name: '3D model' });
      await image.evaluate(async element => {
        await element.decode();
        const canvas = document.createElement('canvas');
        canvas.width = element.naturalWidth;
        canvas.height = element.naturalHeight;
        const context = canvas.getContext('2d');
        context.drawImage(element, 0, 0);
        if (!context.getImageData(0, 0, canvas.width, canvas.height).data.some((value, i) => i % 4 === 3 && value)) {
          throw new Error('The Canvas preview is missing both flat sketches.');
        }
      });
      assert.equal(await page.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content).schemaVersion), 6);
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 5, nodes: [{ id: 852, titleHtml: 'Empty test map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Flat sketches.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 851 && nodes[0]?.canvasModels[0]?.model.solids.length === 2);
      assert.deepEqual(await data(), flat);

      await preview.getByRole('img', { name: '3D model' }).tap();
      await open();
      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      await tool('Circle sketch').tap();
      await openExtrusionOptions(editor, 'tap');
      await sheet.getByLabel('Extrusion type').selectOption('sweep');
      await sheet.getByLabel('Saved path').selectOption({ label: 'Path sketch' });
      await tool('Extrude').tap();
      await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      const swept = await data();
      assert.equal(swept.length, 3);
      assert.equal(swept[0].kind, 'sketch');
      assert.deepEqual(swept[0].profile, flat[0].profile);
      assert.deepEqual(swept[1], flat[1]);
      assert.deepEqual(swept[2].sweep, { profileId: flat[0].id, pathId: flat[1].id });
      const showSweep = async () => {
        await tool('Model tools').tap();
        await tool('Solids and coordinates').tap();
        await tool('Sweep').tap();
      };
      const volume = async () => {
        const detail = await editor.locator('.modeling-panel p').filter({ hasText: 'Volume' }).first().textContent();
        return Number(detail.match(/Volume (.+) units/)[1].replace(/,/g, ''));
      };
      await showSweep();
      const originalVolume = await volume();
      assert.ok(originalVolume > 0);
      await tool('Edit circle').tap();
      await tool('Sketch radius').tap();
      const radius = editor.getByRole('textbox', { name: 'Radius on sketch', exact: true });
      await radius.fill(String(flat[0].sketch.size[0]));
      await radius.press('Enter');
      await tool('Save sketch').tap();
      assert.equal((await data())[0].sketch.size[0], flat[0].sketch.size[0] * 2);
      await showSweep();
      const widerVolume = await volume();
      assert.ok(Math.abs(widerVolume / originalVolume - 4) < .02,
        `Volume ${widerVolume} should be about four times ${originalVolume} after doubling the radius`);
      await tool('Edit path').tap();
      await tool('Sketch options').tap();
      await tool('Remove last segment').tap();
      await tool('Save sketch').tap();
      await showSweep();
      const shorterVolume = await volume();
      assert.ok(shorterVolume < widerVolume * .85, `Volume should drop from ${widerVolume} after shortening the path, got ${shorterVolume}`);
      assert.deepEqual((await data())[2].sweep, swept[2].sweep);
      assert.deepEqual((await data())[1].sketch.path.segments.map(segment => segment.kind), ['line']);
    } finally {
      await page.close();
    }
  });

  test('spline point Undo and Redo keep the sweep draft and saved circle', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [
          { id: 855, titleHtml: 'Point history', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252 }
        ] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      await tool('Model tools').tap();
      await tool('Top').tap();
      const sheet = editor.locator('.modeling-sheet');
      const hint = () => editor.locator('.modeling-stage-panel .modeling-hint').textContent();
      const data = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const choose = async name => {
        await tool('Sketch options').tap();
        await tool(name).tap();
      };
      const tap = async (dx, dy) => {
        const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
        await page.touchscreen.tap(x + width / 2 + dx, y + height / 2 + dy);
      };
      await choose('Circle');
      await tap(0, 0);
      await tap(26, 0);
      await tool('Save sketch').tap();
      const [originalCircle] = await data();
      assert.equal(await tool('Undo').isEnabled(), true);
      await openExtrusionOptions(editor, 'tap');
      await sheet.getByLabel('Extrusion type').selectOption('sweep');
      await tool('Path plane U').tap();
      await faceSketchPlane(editor);
      await choose('Spline');
      assert.equal(await tool('Undo').isDisabled(), true);

      await tap(0, -72);
      assert.match(await hint(), /second spline control point/);
      await page.keyboard.press('Control+z');
      assert.match(await hint(), /first spline control point/);
      assert.equal(await tool('Undo').isDisabled(), true);
      assert.deepEqual(await data(), [originalCircle]);
      await tool('Redo').tap();
      assert.match(await hint(), /second spline control point/);

      await tap(60, -124);
      assert.match(await hint(), /end of the spline/);
      await choose('Undo point');
      assert.match(await hint(), /second spline control point/);
      await tool('Redo').tap();
      assert.match(await hint(), /end of the spline/);
      await tap(119, -124);
      await tool('Use path').tap();
      await sheet.getByText('Path ready.', { exact: true }).waitFor();
      await tool('Path plane U').tap();
      await faceSketchPlane(editor);
      await tool('Undo').tap();
      assert.match(await hint(), /end of the spline/);
      await tool('Undo').tap();
      assert.match(await hint(), /second spline control point/);
      await page.keyboard.press('Control+Shift+z');
      assert.match(await hint(), /end of the spline/);
      await tap(145, -136);
      assert.equal(await tool('Redo').isDisabled(), true);
      await tool('Use path').tap();
      await tool('Extrude').tap();
      await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      const [circle, path, sweep] = await data();
      assert.equal(circle.id, originalCircle.id);
      assert.deepEqual(sweep.sweep, { profileId: circle.id, pathId: path.id });
      assert.equal(path.sketch.path.segments.length, 1);
      assert.equal(path.sketch.path.segments[0].kind, 'spline');
      const [first, second, end] = path.sketch.path.segments[0].points;
      assert.ok(first[0] === 0 && first[1] > 0 && second[0] > 0 && end[0] > second[0]);

      await tool('Undo').tap();
      assert.deepEqual(await data(), [originalCircle]);
      await tool('Redo').tap();
      assert.equal((await data()).length, 3);
    } finally {
      await page.close();
    }
  });

  test('spline control handles can be dragged before and after creating a linked sweep', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true,
      reducedMotion: 'reduce' });
    page.setDefaultTimeout(14000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [
          { id: 857, titleHtml: 'Sweep control points', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252 }
        ] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      await tool('Model tools').tap();
      await tool('Top').tap();
      const sheet = editor.locator('.modeling-sheet');
      const hint = () => editor.locator('.modeling-stage-panel .modeling-hint').textContent();
      const stage = editor.locator('.modeling-stage canvas');
      const point = key => editor.locator(`[data-sketch-path-grip="${key}"]`);
      const touch = await page.context().newCDPSession(page);
      const center = async locator => {
        const { x, y, width, height } = await locator.boundingBox();
        return [x + width / 2, y + height / 2];
      };
      const tap = async (dx, dy) => {
        const [x, y] = await center(stage);
        await page.touchscreen.tap(x + dx, y + dy);
      };
      const drag = async (key, dx, dy) => {
        const grip = point(key);
        const [x, y] = await center(grip);
        const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
        await send('touchStart', [{ x, y, id: 1 }]);
        for (let i = 1; i <= 6; i++) await send('touchMove', [{ x: x + dx * i / 6, y: y + dy * i / 6, id: 1 }]);
        await send('touchEnd', []);
        const [endX, endY] = await center(grip);
        return [endX - x, endY - y];
      };
      const showSweep = async () => {
        await tool('Model tools').tap();
        await tool('Solids and coordinates').tap();
        await tool('Sweep').tap();
      };
      const volume = async () => {
        const detail = await editor.locator('.modeling-panel p').filter({ hasText: 'Volume' }).first().textContent();
        return Number(detail.match(/Volume (.+) units/)[1].replace(/,/g, ''));
      };
      const features = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      await tool('Sketch options').tap();
      await tool('Circle').tap();
      await tap(0, 0);
      await tap(18, 0);
      await openExtrusionOptions(editor, 'tap');
      await sheet.getByLabel('Extrusion type').selectOption('sweep');
      await tool('Path plane U').tap();
      await faceSketchPlane(editor);
      await tool('Sketch options').tap();
      await tool('Spline').tap();
      await tap(0, -64);
      await tap(55, -122);
      assert.equal(await point('0:1').getAttribute('data-control-point'), '');
      const pendingDrag = await drag('0:1', 28, 16);
      assert.ok(pendingDrag[0] > 20 && pendingDrag[1] > 10);
      assert.match(await hint(), /end of the spline/);
      const constrainedDrag = await drag('0:0', 27, -19);
      assert.ok(Math.abs(constrainedDrag[0]) < 1 && constrainedDrag[1] < -12);
      await tap(126, -141);
      const beforeDrag = await center(point('0:1'));
      await drag('0:1', -36, 19);
      const afterDrag = await center(point('0:1'));
      assert.ok(afterDrag[0] < beforeDrag[0] - 24);
      const waitForHandle = position => page.waitForFunction(([x, y]) => {
        const grip = document.querySelector('[data-sketch-path-grip="0:1"]:not([hidden])');
        const bounds = grip?.getBoundingClientRect();
        return bounds && Math.abs(bounds.left + bounds.width / 2 - x) < 1
          && Math.abs(bounds.top + bounds.height / 2 - y) < 1;
      }, position);
      await tool('Undo').tap();
      await waitForHandle(beforeDrag);
      await page.keyboard.press('Control+Shift+z');
      await waitForHandle(afterDrag);
      await tool('Use path').tap();
      await tool('Extrude').tap();
      await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      const [, originalPath, sweep] = await features();
      await showSweep();
      const originalVolume = await volume();
      await tool('Edit path').tap();
      await faceSketchPlane(editor);
      assert.equal(await point('-1:0').getAttribute('data-locked'), '');
      const editedFirst = await drag('0:0', 30, -32);
      assert.ok(Math.abs(editedFirst[0]) < 1 && editedFirst[1] < -20);
      const editedSecond = await drag('0:1', -65, -45);
      assert.ok(editedSecond[0] < -40 && editedSecond[1] < -30);
      await tool('Save sketch').tap();
      const [, editedPath, updatedSweep] = await features();
      const [first, second] = editedPath.sketch.path.segments[0].points;
      assert.equal(first[0], 0);
      assert.notEqual(first[1], originalPath.sketch.path.segments[0].points[0][1]);
      assert.notDeepEqual(second, originalPath.sketch.path.segments[0].points[1]);
      assert.deepEqual(updatedSweep.sweep, sweep.sweep);
      await showSweep();
      const rebuiltVolume = await volume();
      assert.ok(rebuiltVolume > 0 && Math.abs(rebuiltVolume / originalVolume - 1) > .005);
    } finally {
      await page.close();
    }
  });

  test('the 3D workbench saves editable formula sketches and anchored live cutters', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 3, nodes: [{
          id: 812, titleHtml: 'Workshop', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, kind: 'box', name: 'Base', size: [44, 34, 20], position: [0, 0, 0],
            rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }, { id: 813, parentId: 812, titleHtml: '8', name: 'Diameter' }] });
        selectAndPan(nodes[0]);
      });
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling' }).tap();
      await open();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const sheet = editor.locator('.modeling-sheet');
      const stage = editor.locator('canvas[aria-label="3D model preview"]');
      const solids = async () => {
        await tool('Model tools').tap();
        await tool('Solids and coordinates').tap();
      };
      const model = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      assert.ok((await tool('Pointer').boundingBox()).y < (await stage.boundingBox()).y);
      await tool('Model tools').tap();
      await tool('Top').tap();
      const bounds = await stage.boundingBox();
      await page.touchscreen.tap(bounds.x + bounds.width / 2 + 28, bounds.y + bounds.height / 2 - 31);
      await editor.getByText('Face selected. Choose Sketch to draw.', { exact: true }).waitFor();
      await tool('Sketch options').tap();
      await tool('Circle').tap();
      await openExtrusionOptions(editor, 'tap');
      await sheet.getByLabel('Diameter', { exact: true }).fill('$Diameter');
      await sheet.getByLabel('Depth', { exact: true }).fill('24');
      await sheet.getByLabel('Extrusion operation').selectOption('subtract');
      assert.equal(await sheet.getByLabel('Reverse direction').isChecked(), true);
      await tool('Extrude').tap();
      await editor.getByText('Cutter added.', { exact: true }).waitFor();
      let features = await model();
      assert.equal(features[1].anchor.id, 1);
      assert.equal(features[1].cutTarget, 1);
      assert.equal(features[1].sketch.inputs.size[0], '$Diameter');
      await solids();
      await tool('Base').tap();
      const volume = async () => {
        const content = await editor.locator('.modeling-panel p').filter({ hasText: 'Volume' }).first().textContent();
        return Number(content.match(/Volume ([\d,.]+)/)[1].replaceAll(',', ''));
      };
      const initialCut = await volume();
      assert.ok(initialCut > 28000 && initialCut < 29400);
      await editor.getByLabel('Position X', { exact: true }).fill('10');
      await tool('Apply changes').tap();
      assert.equal(await volume(), initialCut, 'Moving the host carries the cut with it');
      await tool('Cutter').tap();
      await editor.getByLabel('Rotation Y (°)', { exact: true }).fill('90');
      await tool('Apply changes').tap();
      await tool('Edit sketch').tap();
      await openExtrusionOptions(editor, 'tap');
      assert.equal(await sheet.getByLabel('Diameter', { exact: true }).inputValue(), '$Diameter');
      await sheet.getByLabel('Depth', { exact: true }).fill('2.4 cm');
      await tool('Apply sketch').tap();
      features = await model();
      assert.equal(features[1].rotation[1], 90);
      assert.equal(features[1].size[0], 24);
      await tool('Done').tap();
      await page.evaluate(() => {
        nodes[1].titleHtml = '12';
        renderMapLayout(true, true);
      });
      await open();
      await solids();
      await tool('Cutter').tap();
      await tool('Edit sketch').tap();
      await openExtrusionOptions(editor, 'tap');
      assert.equal(await sheet.locator('output').textContent(), '12 mm');
      await tool('Apply sketch').tap();
      await solids();
      await tool('Unanchor').tap();
      features = await model();
      assert.equal(features[1].cutTarget, 1);
      assert.equal(features[1].anchor, undefined);
      await tool('Done').tap();
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Workshop.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 812);
      assert.deepEqual(await model(), features);
    } finally {
      await page.close();
    }
  });

  test('a fixed cutter respects creation order for separate and joined extrusions', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const pose = { rotation: [0, 0, 0], scale: [1, 1, 1] };
        loadJsonData({ schemaVersion: 4, name: 'Joined live cut', nodes: [{
          id: 838, titleHtml: 'Cut model', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          modelNodeView: { direction: [0, -.00001, 1], roll: 0 },
          canvasModels: [{ id: 1, model: { solids: [
            { ...pose, id: 1, kind: 'box', name: 'Base', position: [0, 0, 0], size: [40, 40, 10] },
            { ...pose, id: 2, kind: 'extrusion', name: 'Cut', position: [0, 0, -6], size: [28], cutTarget: 1,
              profile: [[-5, -5], [5, -5], [5, 5], [-5, 5]] }
          ] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      const preview = page.locator('.model-node-view');
      const image = preview.getByRole('img', { name: '3D model' });
      const pixels = () => image.evaluate(async img => {
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const context = canvas.getContext('2d');
        context.drawImage(img, 0, 0);
        const alpha = column => context.getImageData(Math.floor(canvas.width * column), Math.floor(canvas.height / 2), 1, 1).data[3];
        return { src: img.src, hole: alpha(.5), solid: alpha(.62) };
      });
      const original = await pixels();
      assert.equal(original.hole, 0);
      assert.equal(original.solid, 255);
      await preview.getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const sheet = editor.locator('.modeling-sheet');
      await tool('Sketch options').tap();
      await tool('Centered rectangle').tap();
      await openExtrusionOptions(editor, 'tap');
      for (const [label, value] of [['Width', '40'], ['Height', '40'], ['Depth', '10'], ['Start offset', '5']]) {
        await sheet.getByLabel(label, { exact: true }).fill(value);
      }
      await tool('Extrude').tap();
      await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      const volume = () => editor.locator('.modeling-panel p').filter({ hasText: 'Volume' }).first().textContent();
      assert.match(await volume(), /Volume 16[,.]000 units³/);
      assert.equal(await page.evaluate(() => nodes[0].canvasModels[0].model.solids.some(solid => solid.kind === 'boolean')), false);
      await tool('Model tools').tap();
      await tool('Top').tap();
      await tool('Done').tap();
      await page.waitForFunction(src => document.querySelector('.model-node-view img')?.src !== src, original.src);
      const separate = await pixels();
      assert.equal(separate.hole, 255, 'Material added after the cut stays solid');
      assert.equal(separate.solid, 255);

      await preview.getByRole('button', { name: '3D modeling', exact: true }).tap();
      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      await tool('Base').tap();
      await tool('Combine').tap();
      await editor.getByText('Combine added.', { exact: true }).waitFor();
      assert.match(await volume(), /Volume 31[,.]000 units³/);
      await tool('Model tools').tap();
      await tool('Top').tap();
      await tool('Done').tap();
      const combined = await pixels();
      assert.equal(combined.hole, 255, 'Combining keeps the original cut and the later material');
      assert.equal(combined.solid, 255);

      const bytes = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Joined live cut.jmm', mimeType: 'application/zip', buffer: bytes });
      await page.waitForFunction(() => nodes[0]?.id === 838);
      assert.deepEqual(await pixels(), combined);
    } finally {
      await page.close();
    }
  });

  test('dragging a fixed cutter in the solids list changes what it cuts and preserves the new JMM order', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const pose = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 881, titleHtml: 'Reorder a shell cutter', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [
            { ...pose, id: 1, kind: 'box', name: 'Shell', size: [44, 36, 18] },
            { ...pose, id: 2, kind: 'extrusion', name: 'Cutter', start: -4, size: [14], cutTarget: 1,
              profile: [[-16,-12],[16,-12],[16,12],[-16,12]] },
            { ...pose, id: 3, kind: 'box', name: 'Insert', position: [13, 0, -2], size: [8, 8, 4] }
          ] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const panel = editor.locator('.modeling-panel');
      const handle = tool('Reorder Cutter');
      const features = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const order = async () => (await features()).map(feature => feature.id);
      const visibleOrder = () => panel.locator('.modeling-feature-row').evaluateAll(rows => rows.map(row => Number(row.dataset.featureId)));
      const touch = await page.context().newCDPSession(page);
      async function open() {
        await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
        await tool('Model tools').tap();
        await tool('Solids and coordinates').tap();
        await tool('Insert').tap();
      }
      async function dragOver(target, bottom) {
        const grip = await handle.boundingBox();
        const row = await target.boundingBox();
        const start = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
        const drop = { x: start.x, y: row.y + (bottom ? .8 : .2) * row.height };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [drop] });
        assert.equal(await target.locator('..').getAttribute('data-drop'), bottom ? 'after' : 'before');
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      }

      await open();
      const originalCutter = (await features())[1];
      assert.deepEqual(await visibleOrder(), [1, 2, 3]);
      await panel.getByText('Volume 256 units³', { exact: true }).waitFor();
      await dragOver(tool('Insert'), true);
      await panel.getByText('Volume 32 units³', { exact: true }).waitFor();
      assert.deepEqual(await order(), [1, 3, 2]);
      assert.deepEqual(await visibleOrder(), [1, 3, 2]);
      assert.deepEqual((await features())[2], originalCutter);

      await tool('Undo').tap();
      assert.deepEqual(await order(), [1, 2, 3]);
      await panel.getByText('Volume 256 units³', { exact: true }).waitFor();
      await tool('Redo').tap();
      assert.deepEqual(await order(), [1, 3, 2]);
      await panel.getByText('Volume 32 units³', { exact: true }).waitFor();

      await handle.press('ArrowUp');
      assert.deepEqual(await order(), [1, 2, 3]);
      await page.keyboard.press('ArrowDown');
      assert.deepEqual(await order(), [1, 3, 2]);
      await dragOver(tool('Shell'), false);
      await editor.getByText('Keep Cutter after Shell.', { exact: true }).waitFor();
      assert.deepEqual(await order(), [1, 3, 2]);

      await tool('Done').tap();
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 7, nodes: [{ id: 882, titleHtml: 'Empty' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Reordered cutter.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 881);
      await page.evaluate(() => selectAndPan(nodes[0]));
      await open();
      await panel.getByText('Volume 32 units³', { exact: true }).waitFor();
      assert.deepEqual(await visibleOrder(), [1, 3, 2]);
      assert.deepEqual((await features())[2], originalCutter);
    } finally {
      await page.close();
    }
  });

  test('a Through all cutter reaches a later solid and keeps its fixed depth after a JMM round trip', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const pose = { rotation: [0, 0, 0], scale: [1, 1, 1] };
        loadJsonData({ schemaVersion: 4, name: 'Through all test', nodes: [{
          id: 844, titleHtml: 'Through all test', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          modelNodeView: { direction: [0, -.00001, 1], roll: 0 },
          canvasModels: [{ id: 1, model: { solids: [
            { ...pose, id: 1, kind: 'box', name: 'Base', position: [0, 0, 0], size: [40, 40, 10] },
            { ...pose, id: 2, kind: 'extrusion', name: 'Cut', position: [0, 0, -6], size: [14], cutTarget: 1,
              profile: [[-5, -5], [5, -5], [5, 5], [-5, 5]],
              sketch: { tool: 'center', unit: 'mm', origin: [0, 0], size: [10, 10],
                inputs: { origin: ['0', '0'], size: ['10', '10'], depth: '14' } } }
          ] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      const preview = page.locator('.model-node-view');
      const image = preview.getByRole('img', { name: '3D model' });
      const open = () => preview.getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const sheet = editor.locator('.modeling-sheet');
      const mode = sheet.getByLabel('Depth mode');
      const depth = sheet.getByLabel('Depth', { exact: true });
      const solids = async () => {
        await tool('Model tools').tap();
        await tool('Solids and coordinates').tap();
      };
      const editCut = async () => {
        await solids();
        await tool('Cut').tap();
        await tool('Edit sketch').tap();
        await openExtrusionOptions(editor, 'tap');
      };
      const volume = () => editor.locator('.modeling-panel p').filter({ hasText: 'Volume' }).first().textContent();
      const switchToCanvas = async () => {
        await tool('Model tools').tap();
        await tool('Top').tap();
        await tool('Done').tap();
      };
      const cutter = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids.find(solid => solid.id === 2));
      const pixels = () => image.evaluate(async img => {
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const context = canvas.getContext('2d');
        context.drawImage(img, 0, 0);
        const alpha = column => context.getImageData(Math.floor(canvas.width * column), Math.floor(canvas.height / 2), 1, 1).data[3];
        return { src: img.src, hole: alpha(.5), solid: alpha(.62) };
      });
      const original = await pixels();
      await open();
      await editCut();
      assert.equal(await mode.inputValue(), 'fixed');
      assert.equal(await depth.inputValue(), '14');
      await mode.selectOption('through');
      assert.equal(await depth.isVisible(), false);
      await tool('Apply sketch').tap();
      await editor.getByText('Sketch updated.', { exact: true }).waitFor();
      assert.equal((await cutter()).throughAll, true);
      assert.deepEqual((await cutter()).size, [14]);
      await tool('Sketch options').tap();
      await tool('Centered rectangle').tap();
      await openExtrusionOptions(editor, 'tap');
      for (const [label, value] of [['Width', '40'], ['Height', '40'], ['Depth', '10'], ['Start offset', '12']]) {
        await sheet.getByLabel(label, { exact: true }).fill(value);
      }
      await tool('Extrude').tap();
      await editor.getByText('Solid extruded.', { exact: true }).waitFor();
      await solids();
      assert.match(await volume(), /Volume 15[,.]000 units³/);
      await switchToCanvas();
      await page.waitForFunction(src => document.querySelector('.model-node-view img')?.src !== src, original.src);
      const cut = await pixels();
      assert.equal(cut.hole, 0);
      assert.equal(cut.solid, 255);

      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Through all test.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 844);
      assert.deepEqual(await pixels(), cut);
      await image.tap();
      await open();
      await editCut();
      assert.equal(await mode.inputValue(), 'through');
      await mode.selectOption('fixed');
      assert.equal(await depth.inputValue(), '14');
      await tool('Apply sketch').tap();
      await editor.getByText('Sketch updated.', { exact: true }).waitFor();
      await solids();
      await tool('Extrusion').tap();
      assert.match(await volume(), /Volume 16[,.]000 units³/);
      await switchToCanvas();
      await page.waitForFunction(src => document.querySelector('.model-node-view img')?.src !== src, cut.src);
      assert.equal((await pixels()).hole, 255);
    } finally {
      await page.close();
    }
  });

  test('the 3D workbench nudges, quarter-turns and translates on a chosen axis', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 780, height: 820 } });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 3, nodes: [{
          id: 815, titleHtml: 'Axis test', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, kind: 'box', name: 'Block', size: [20, 30, 40], position: [0, 0, 0],
            rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }, { id: 816, parentId: 815, titleHtml: '92.5', name: 'Twist' }] });
        selectAndPan(nodes[0]);
      });
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling' }).click();
      await open();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const pose = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids[0]);
      async function hitPoint(selector) {
        return editor.locator(selector).evaluate(path => {
          const matrix = path.getScreenCTM();
          for (let i = 2; i < 24; i++) {
            const point = path.getPointAtLength(path.getTotalLength() * i / 24).matrixTransform(matrix);
            if (document.elementFromPoint(point.x, point.y) === path) return { x: point.x, y: point.y };
          }
          throw new Error('No exposed target on the transform handle.');
        });
      }
      await editor.locator('.modeling-rotation-handles').waitFor({ state: 'hidden' });
      await tool('Rotate').click();
      const ring = await hitPoint('.modeling-rotation-hit[data-axis="X"]');
      assert.equal(await editor.locator('.modeling-axis-move:visible').count(), 0);
      await page.mouse.click(ring.x, ring.y);
      await tool('Rotate X by 90°').click();
      assert.equal((await pose()).rotation[0], 90);
      await tool('Rotate X by -5°').click();
      assert.equal((await pose()).rotation[0], 85);
      const angle = editor.getByRole('textbox', { name: 'Angle X', exact: true });
      await angle.fill('$Twist');
      await tool('Apply axis value').click();
      assert.equal((await pose()).rotation[0], 92.5);
      assert.equal((await pose()).motions.rotate.source, '$Twist');
      await tool('Move').click();
      assert.equal(await editor.locator('.modeling-rotation-ring:visible').count(), 0);
      const selector = '.modeling-rotation-hit[data-move-axis="Y"]';
      const arrow = await hitPoint(selector);
      const direction = await editor.locator(selector).evaluate(path => {
        const matrix = path.getScreenCTM();
        const a = path.getPointAtLength(0).matrixTransform(matrix);
        const b = path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix);
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        return [(b.x - a.x) / length, (b.y - a.y) / length];
      });
      await page.mouse.move(arrow.x, arrow.y);
      await page.mouse.down();
      await page.mouse.move(arrow.x + 28 * direction[0], arrow.y + 28 * direction[1], { steps: 6 });
      await page.mouse.up();
      const dragged = (await pose()).position;
      assert.ok(Math.abs(dragged[0]) < .001 && Math.abs(dragged[1]) < .001 && dragged[2] > 0);
      const distance = editor.getByRole('textbox', { name: 'Distance Y', exact: true });
      await distance.fill('1 cm');
      await tool('Apply axis value').click();
      const { position, motions } = await pose();
      assert.ok(Math.abs(position[0]) < .001 && Math.abs(position[1]) < .001 && Math.abs(position[2] - 10) < .001);
      assert.equal(motions.rotate.source, '$Twist');
      await tool('Done').click();
      await page.evaluate(() => { nodes[1].titleHtml = '67.5'; renderMapLayout(true, true); });
      await open();
      await tool('Model tools').click();
      await tool('Solids and coordinates').click();
      assert.equal(await editor.getByLabel('Rotation X (°)', { exact: true }).inputValue(), '67.5');
    } finally {
      await page.close();
    }
  });

  test('modeling tools separate linked features from independent copies across a JMM round trip', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 869, titleHtml: 'Linked solids', bodyType: 'model3d', rolledUp: false, bodyW: 280, bodyH: 250,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, kind: 'box', name: 'Tile', size: [12, 8, 4], position: [21, 0, 0],
            rotation: [0, 0, 0], scale: [1, 1, 1]
          }] } }]
        }, { id: 871, parentId: 869, titleHtml: '2', name: 'TilesAcross' },
        { id: 872, parentId: 869, titleHtml: '0xf', name: 'TileGap' }] });
        selectAndPan(nodes[0]);
      });
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      await open();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const solids = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const more = async name => { await tool('Model tools').tap(); await tool(name).tap(); };
      await more('Copy object');
      await more('Paste object');
      await more('Top');
      await tool('Mirror').tap();
      const source = editor.getByLabel('Source object');
      const reference = editor.getByLabel('Mirror reference');
      await source.selectOption('1');
      await tool('Pick planar face').tap();
      const stage = await editor.locator('.modeling-stage canvas').boundingBox();
      await page.touchscreen.tap(stage.x + stage.width / 2, stage.y + stage.height / 2);
      assert.equal(await reference.inputValue(), 'Picked face');
      assert.equal(await source.inputValue(), '1');
      await reference.selectOption('YZ plane');
      await tool('Create mirror').tap();
      await tool('Linear replication').tap();
      await editor.getByLabel('Source object').selectOption('1');
      const count = editor.getByLabel('Y count');
      await count.fill('$Til');
      await editor.getByRole('option', { name: '$TilesAcross', exact: true }).waitFor();
      await count.press('ArrowDown');
      assert.equal(await editor.locator('.formula-autocomplete [aria-selected="true"]').textContent(), '$TileGap');
      await count.press('ArrowUp');
      await count.press('Enter');
      assert.equal(await count.inputValue(), '$TilesAcross');
      assert.equal((await solids()).length, 3);
      await count.fill('=IN');
      await editor.getByRole('option', { name: 'INT', exact: true }).waitFor();
      await count.press('Tab');
      assert.equal(await count.inputValue(), '=INT(');
      await count.pressSequentially('DI');
      await editor.getByRole('option', { name: 'DIV', exact: true }).waitFor();
      await count.press('Tab');
      assert.equal(await count.inputValue(), '=INT(DIV(');
      await count.pressSequentially('MU');
      await editor.getByRole('option', { name: 'MUL', exact: true }).waitFor();
      await count.press('Tab');
      await count.pressSequentially('$TilesAcross,2)+1,2))');
      const spacing = editor.getByLabel('X spacing');
      await spacing.fill('=FOR');
      await spacing.press('Tab');
      assert.equal(await spacing.inputValue(), '=FORMAT(');
      assert.match(await editor.locator('.formula-format-help').textContent(), /zero-pad to four digits/);
      await spacing.fill('=SU');
      await editor.getByRole('option', { name: 'SUM', exact: true }).tap();
      await spacing.pressSequentially('1,mO');
      await editor.getByRole('option', { name: 'MOD', exact: true }).waitFor();
      await spacing.press('Tab');
      await spacing.pressSequentially('$TileG');
      await editor.getByRole('option', { name: '$TileGap', exact: true }).tap();
      await spacing.pressSequentially(',0x14)) mm');
      assert.equal(await spacing.inputValue(), '=SUM(1,MOD($TileGap,0x14)) mm');
      await tool('Create pattern').tap();
      await more('Solids and coordinates');
      await tool('Tile').tap();
      const width = editor.getByLabel('Width', { exact: true });
      await width.fill('=PO');
      await editor.getByRole('option', { name: 'POW', exact: true }).tap();
      assert.equal(await width.inputValue(), '=POW(');
      await width.pressSequentially('AD');
      await editor.getByRole('option', { name: 'ADD', exact: true }).waitFor();
      await width.press('Tab');
      await width.pressSequentially('$TilesAcross,2),2)');
      const scale = editor.getByLabel('Scale X', { exact: true });
      await scale.fill('=RO');
      await editor.getByRole('option', { name: 'ROUND', exact: true }).tap();
      await scale.pressSequentially('SQ');
      await editor.getByRole('option', { name: 'SQRT', exact: true }).tap();
      assert.equal(await scale.inputValue(), '=ROUND(SQRT(');
      await scale.pressSequentially('$TilesAcross),3)');
      const position = editor.getByLabel('Position Z', { exact: true });
      await position.fill('=BI');
      await editor.getByRole('option', { name: 'BIN', exact: true }).tap();
      await position.pressSequentially('-0o3)');
      await tool('Apply changes').tap();
      function verify([source, copy, mirror, pattern]) {
        assert.equal(source.expressions.size[0], '=POW(ADD($TilesAcross,2),2)');
        assert.equal(source.expressions.scale[0], '=ROUND(SQRT($TilesAcross),3)');
        assert.equal(source.position[2], -3);
        assert.equal(source.expressions.position[2], '=BIN(-0o3)');
        assert.equal(copy.kind, 'box');
        assert.equal(copy.source, undefined);
        assert.deepEqual(copy.position, [31, 0, 0]);
        assert.equal(mirror.source, source.id);
        assert.deepEqual(mirror.reference.normal, [1, 0, 0]);
        assert.equal(pattern.source, source.id);
        assert.deepEqual(pattern.counts, [3, 2, 1]);
        assert.deepEqual(pattern.spacing, [16, 20, 20]);
        assert.equal(pattern.patternInputs.counts[1], '=INT(DIV(MUL($TilesAcross,2)+1,2))');
        assert.equal(pattern.patternInputs.spacing[0], '=SUM(1,MOD($TileGap,0x14)) mm');
      }
      verify(await solids());
      await tool('Done').tap();
      await editor.waitFor({ state: 'detached' });
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 4, nodes: [{ id: 870, titleHtml: 'Empty map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').click();
      await page.getByRole('button', { name: 'Import JMM' }).click();
      await (await chooser).setFiles({ name: 'Linked solids.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 869);
      verify(await solids());
      const pattern = (await solids()).at(-1);
      await page.evaluate(() => {
        nodes.find(node => node.name === 'TilesAcross').titleHtml = '3';
        nodes.find(node => node.name === 'TileGap').titleHtml = '0b10001';
        renderMapLayout(true, true);
        selectAndPan(nodes[0]);
      });
      await open();
      await more('Solids and coordinates');
      await tool(pattern.name).tap();
      await tool('Edit linear replication').tap();
      await editor.getByLabel('X count').fill('4');
      await editor.getByLabel('Y spacing').fill('0x12 mm');
      await tool('Apply changes').tap();
      const updated = await solids();
      assert.deepEqual(updated.at(-1).counts, [4, 3, 1]);
      assert.deepEqual(updated.at(-1).spacing, [18, 18, 20]);
      assert.equal(updated[0].size[0], 25);
      assert.equal(updated[0].scale[0], 1.732);
      assert.equal(updated[1].size[0], 12);
      assert.equal(updated[1].scale[0], 1);
    } finally {
      await page.close();
    }
  });

  test('modeling tools separate a linked sketch mirror from a pasted editable sketch', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 430, height: 870 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const transform = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
        loadJsonData({ schemaVersion: 8, nodes: [{
          id: 872, titleHtml: 'Sketch symmetry', bodyType: 'model3d', rolledUp: false, bodyW: 280, bodyH: 250,
          canvasModels: [{ id: 1, model: { solids: [{
            ...transform, id: 1, name: 'Guide', kind: 'sketch', construction: true, profile: [[0,-25],[0,25]],
            sketch: { tool: 'path', unit: 'mm', path: { start: [0,-25], closed: false, segments: [
              { kind: 'line', points: [[0,25]] }
            ] } }
          }, {
            ...transform, id: 2, name: 'Rectangle', kind: 'sketch', profile: [[9,-4],[21,-4],[21,4],[9,4]],
            sketch: { tool: 'center', origin: [15,0], size: [12,8], unit: 'mm',
              inputs: { origin: ['15','0'], size: ['12','8'] } }
          }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const more = async name => { await tool('Model tools').tap(); await tool(name).tap(); };
      await tool('Mirror').tap();
      await editor.getByLabel('Mirror reference').selectOption('Line in Guide');
      await tool('Create mirror').tap();
      await more('Copy object');
      await more('Paste object');
      const [guide, source, mirror, copy] = await page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      assert.equal(guide.construction, true);
      assert.equal(mirror.source, source.id);
      assert.deepEqual(mirror.reference, { id: guide.id, line: 0 });
      assert.equal(copy.source, undefined);
      assert.equal(copy.kind, 'sketch');
      assert.deepEqual(copy.sketch.origin, [-15, 0]);
      assert.deepEqual(copy.sketch.size, [12, 8]);
      assert.deepEqual(copy.position, [10, 0, 0]);
    } finally {
      await page.close();
    }
  });

  test('edge treatments preview an exact chamfer and face shaping preserves the opposite cap', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 640, height: 800 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 871, titleHtml: 'Shape a face', bodyType: 'model3d', rolledUp: false, bodyW: 280, bodyH: 250,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, name: 'Extruded rectangle', kind: 'extrusion', size: [20], position: [0, 0, 0],
            rotation: [0, 0, 0], scale: [1, 1, 1], profile: [[-30,-18],[30,-18],[30,18],[-30,18]],
            sketch: { tool: 'center', origin: [0, 0], size: [60, 36], unit: 'mm',
              inputs: { origin: ['0','0'], size: ['60','36'], depth: '20' } }
          }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).click();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const more = async name => { await tool('Model tools').click(); await tool(name).click(); };
      const stage = () => editor.locator('.modeling-stage canvas').boundingBox();
      const solids = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      await more('Top');
      await tool('Extrude profile').click();
      const top = await stage();
      await page.mouse.click(top.x + top.width / 2, top.y + top.height / 2);
      const extrusion = editor.locator('.modeling-extrusion-overlay');
      await extrusion.getByRole('button', { name: /Edit extrusion depth/ }).click();
      const depth = extrusion.getByRole('textbox', { name: 'Extrusion depth', exact: true });
      await depth.fill('2.8 cm');
      await depth.press('Enter');
      await extrusion.getByRole('button', { name: /Apply/ }).click();
      const [shaped] = await solids();
      assert.deepEqual(shaped.sketch.origin, [0, 0]);
      assert.deepEqual(shaped.sketch.size, [60, 36]);
      assert.deepEqual(shaped.size, [28]);
      assert.equal(shaped.start ?? 0, 0);

      await tool('Sketch dimension').click();
      const hover = editor.locator('.modeling-dimension-overlay .hover-geometry');
      const { x, y, width, height } = await stage();
      const centerX = x + width / 2;
      for (let scan = y + 65; scan < y + height / 2; scan += 9) {
        await page.mouse.move(centerX, scan);
        if (await hover.count()) break;
      }
      await hover.waitFor({ state: 'attached' });
      const [left, right] = (await hover.getAttribute('points')).split(' ').map(point => point.split(',').map(Number));
      const edgeY = y + (left[1] + right[1]) / 2;
      await tool('Chamfer').click();
      await tool('Chamfer').click();
      await editor.getByLabel('Distance', { exact: true }).fill('0.3 cm');
      await tool('Select edges').click();
      await page.mouse.click(centerX, edgeY);
      await tool('Apply chamfer').waitFor();
      await tool('Done').click();
      const [, chamfer] = await solids();
      assert.equal(chamfer.kind, 'edgeFinish');
      assert.equal(chamfer.source, shaped.id);
      assert.equal(chamfer.finish.tool, 'chamfer');
      assert.equal(chamfer.finish.size, 3);
    } finally {
      await page.close();
    }
  });

  test('Fillet rounds a circular rim from the touch toolbar and survives JMM export', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 850 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 7, nodes: [{
          id: 884, titleHtml: 'Rounded rim', bodyType: 'model3d', rolledUp: false, bodyW: 260, bodyH: 230,
          canvasModels: [{ id: 1, model: { solids: [{
            id: 1, name: 'Cylinder', kind: 'extrusion', size: [18], position: [0, 0, 0],
            rotation: [0, 0, 0], scale: [1, 1, 1],
            profile: Array.from({ length: 48 }, (_, i) => [20 * Math.cos(i * Math.PI / 24), 20 * Math.sin(i * Math.PI / 24)]),
            sketch: { tool: 'circle', origin: [0, 0], size: [40], unit: 'mm',
              inputs: { origin: ['0', '0'], size: ['40'], depth: '18' } }
          }] } }]
        }] });
        selectAndPan(nodes[0]);
      });
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      await open();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const solids = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const sheet = editor.locator('.modeling-sheet');
      await tool('Model tools').tap();
      await tool('Top').tap();
      const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
      await tool('Sketch dimension').tap();
      const hover = editor.locator('.modeling-dimension-overlay .hover-geometry');
      for (let scan = y + 65; scan < y + height / 2; scan += 7) {
        await page.mouse.move(x + width / 2, scan);
        if (await hover.count()) break;
      }
      await hover.waitFor({ state: 'attached' });
      const [a, b] = (await hover.getAttribute('points')).split(' ').map(point => point.split(',').map(Number));
      const rim = () => page.touchscreen.tap(x + (a[0] + b[0]) / 2, y + (a[1] + b[1]) / 2);

      await tool('Fillet').tap();
      assert.equal(await tool('Fillet').getAttribute('aria-pressed'), 'true');
      assert.ok(!await sheet.isVisible());
      await tool('Fillet').tap();
      await sheet.getByRole('heading', { name: 'Fillet options' }).waitFor();
      await sheet.getByLabel('Radius').fill('30 mm');
      await tool('Select edges').tap();
      await rim();
      await editor.locator('.modeling-error').getByText('Choose a radius or bevel smaller than the straight extrusion depth.').waitFor();
      assert.equal((await solids()).length, 1);

      await tool('Fillet').tap();
      await sheet.getByLabel('Radius').fill('0.25 cm');
      await tool('Update preview').tap();
      assert.ok(await tool('Apply fillet').isEnabled());
      await tool('Cancel').tap();
      assert.equal((await solids()).length, 1);
      await rim();
      await tool('Apply fillet').tap();
      assert.equal((await solids())[1].finish.size, 2.5);
      await tool('Fillet').tap();
      await sheet.getByLabel('Radius').fill('3 mm');
      await tool('Apply changes').tap();
      const [, rounded] = await solids();
      assert.deepEqual([rounded.kind, rounded.source, rounded.finish.tool, rounded.finish.rim, rounded.finish.size],
        ['edgeFinish', 1, 'fillet', 'end', 3]);

      await tool('Done').tap();
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 7, nodes: [{ id: 885, titleHtml: 'Empty' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Rounded rim.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 884);
      assert.deepEqual((await solids())[1].finish, rounded.finish);
      await page.evaluate(() => selectAndPan(nodes[0]));
      await open();
      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      await editor.getByText(/^Volume [\d,.]+ units³$/).waitFor();
    } finally {
      await page.close();
    }
  });

  test('Grouped edge finishes apply adjacent edges together and keep a shared dimension after JMM export', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 460, height: 850 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const more = async name => { await tool('Model tools').tap(); await tool(name).tap(); };
      const solids = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);
      const sheet = editor.locator('.modeling-sheet');
      for (const [mode, field] of [['Fillet', 'Radius'], ['Chamfer', 'Distance']]) {
        await page.evaluate(() => {
          loadJsonData({ schemaVersion: 8, nodes: [{
            id: 886, titleHtml: 'Grouped edges', bodyType: 'model3d', rolledUp: false, bodyW: 260, bodyH: 230,
            canvasModels: [{ id: 1, model: { solids: [{ id: 1, kind: 'box', name: 'Stock', size: [50, 38, 20],
              position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }] } }]
          }] });
          selectAndPan(nodes[0]);
        });
        await open();
        await more('Top');
        await tool('Sketch dimension').tap();
        const hover = editor.locator('.modeling-dimension-overlay .hover-geometry');
        const { x, y, width, height } = await editor.locator('.modeling-stage canvas').boundingBox();
        async function findEdge(horizontal) {
          const count = horizontal ? height : width;
          for (let distance = 12; distance < count / 2 - 18; distance += 7) {
            await page.mouse.move(x + (horizontal ? width / 2 : distance), y + (horizontal ? distance : height / 2));
            if (!await hover.count()) continue;
            const [a, b] = (await hover.getAttribute('points')).split(' ').map(point => point.split(',').map(Number));
            if (horizontal ? Math.abs(a[1] - b[1]) > 1 : Math.abs(a[0] - b[0]) > 1) continue;
            return [x + (a[0] + b[0]) / 2, y + (a[1] + b[1]) / 2];
          }
          assert.fail('Expected to find a visible edge');
        }
        const top = await findEdge(true), left = await findEdge(false);
        await tool(mode).tap();
        await tool(mode).tap();
        await sheet.getByLabel(field).fill('2 mm');
        await tool('Select edges').tap();
        await page.touchscreen.tap(...top);
        await sheet.getByText(/1 edge selected/).waitFor();
        await page.touchscreen.tap(...left);
        await sheet.getByText(/2 edges selected/).waitFor();
        await page.touchscreen.tap(...top);
        await sheet.getByText(/1 edge selected/).waitFor();
        await page.touchscreen.tap(...top);
        await sheet.getByText(/2 edges selected/).waitFor();
        assert.equal((await solids()).length, 1);
        await tool('Apply ' + mode.toLowerCase()).tap();
        const [, grouped] = await solids();
        assert.equal(grouped.finish.edges.length, 2);
        assert.equal(grouped.finish.size, 2);
        await tool('Undo').tap();
        assert.equal((await solids()).length, 1);
        await tool('Redo').tap();
        assert.deepEqual((await solids())[1].finish, grouped.finish);
        await tool('Done').tap();
        assert.equal(await page.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content).schemaVersion), 9);
        const archive = await readFile(await (await downloadMapArchive(page)).path());

        await page.reload();
        await page.waitForFunction(() => initComplete);
        await page.evaluate(() => loadJsonData({ schemaVersion: 8, nodes: [{ id: 887, titleHtml: 'Empty' }] }));
        const chooser = page.waitForEvent('filechooser');
        await page.locator('#tbBack').tap();
        await page.getByRole('button', { name: 'Import JMM' }).tap();
        await (await chooser).setFiles({ name: 'Grouped edges.jmm', mimeType: 'application/zip', buffer: archive });
        await page.waitForFunction(() => nodes[0]?.id === 886);
        assert.deepEqual((await solids())[1].finish, grouped.finish);
        await page.evaluate(() => selectAndPan(nodes[0]));
        await open();
        await more('Solids and coordinates');
        await tool(grouped.name).tap();
        const volume = editor.getByText(/^Volume [\d,.]+ units³$/);
        const before = await volume.textContent();
        await tool('Edit ' + mode.toLowerCase()).tap();
        await sheet.getByText(/2 edges share this/).waitFor();
        await sheet.getByLabel(field).fill('0.4 cm');
        await tool('Apply changes').tap();
        assert.deepEqual((await solids())[1].finish, { ...grouped.finish, size: 4, input: '0.4 cm' });
        await more('Solids and coordinates');
        await tool(grouped.name).tap();
        const value = text => Number(text.replace(/[^\d.]/g, ''));
        assert.ok(value(await volume.textContent()) < value(before), 'The shared dimension changes the solid');
        await tool('Done').tap();
        await editor.waitFor({ state: 'detached' });
      }
    } finally {
      await page.close();
    }
  });

  test('Canvas models stay visible, move and resize independently, and reopen the clicked solid', async () => {
    const modelPage = await browser.newPage({ offline: true, viewport: { width: 1040, height: 790 } });
    modelPage.setDefaultTimeout(10000);
    const errors = [];
    modelPage.on('pageerror', error => errors.push(error.message));
    try {
      await modelPage.goto(MAP_URL);
      await modelPage.waitForFunction(() => initComplete);
      await modelPage.evaluate(() => {
        loadJsonData({ schemaVersion: 3, nodes: [
          { id: 556, titleHtml: 'Placed model', bodyType: 'canvas', rolledUp: false, bodyW: 460, bodyH: 340 }
        ] });
        selectAndPan(nodes[0]);
      });
      const body = modelPage.locator('.node > .canvas-viewport');
      const image = body.getByRole('img', { name: '3D model', exact: true });
      const editor = modelPage.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const atSolid = async id => image.evaluate((img, featureId) => {
        const rect = img.getBoundingClientRect();
        const view = nodes.find(node => node.el === img.closest('.node'));
        for (let yi = 2; yi <= 18; yi++) {
          for (let xi = 2; xi <= 18; xi++) {
            const x = rect.left + rect.width * xi / 20;
            const y = rect.top + rect.height * yi / 20;
            if (MindMap.pickCanvasModelAt(view, x, y)?.solid === featureId) return [x, y];
          }
        }
        throw new Error('The solid is not visible in the Canvas preview');
      }, id);
      await modelPage.evaluate(() => MindMap.openCanvasModeler(nodes[0]));
      await tool('Add 3D shape').click();
      await editor.getByLabel('3D shape', { exact: true }).selectOption('sphere');
      await tool('Add 3D shape').click();
      await editor.getByLabel('Position X', { exact: true }).fill('38');
      await tool('Apply changes').click();
      assert.equal(await tool('Sphere').getAttribute('aria-pressed'), 'true');
      await tool('Done').click();
      await image.waitFor();
      await image.evaluate(img => img.decode());
      const initial = await image.boundingBox();

      await modelPage.mouse.click(...await atSolid(1));
      assert.equal(await image.evaluate(img => getComputedStyle(img).outlineStyle), 'solid');
      const [x, y] = await atSolid(1);
      const originalPan = await modelPage.evaluate(() => [nodes[0].innerPanX || 0, nodes[0].innerPanY || 0]);
      await modelPage.mouse.move(x, y);
      await modelPage.mouse.down();
      await modelPage.mouse.move(x + 45, y + 26, { steps: 5 });
      await modelPage.mouse.up();
      const placed = await image.boundingBox();
      assert.ok(Math.abs(placed.x - initial.x - 45) < 2);
      assert.ok(Math.abs(placed.y - initial.y - 26) < 2);
      assert.deepEqual(await modelPage.evaluate(() => [nodes[0].innerPanX || 0, nodes[0].innerPanY || 0]), originalPan);
      await modelPage.locator('#tbUndo').click();
      assert.ok(Math.abs((await image.boundingBox()).x - initial.x) < 2);
      await modelPage.locator('#tbRedo').click();
      assert.ok(Math.abs((await image.boundingBox()).x - placed.x) < 2);

      const geometry = () => modelPage.evaluate(() => JSON.stringify(nodes[0].canvasModels[0].model));
      const originalGeometry = await geometry();
      const grips = body.locator('.canvas-model-grip');
      assert.equal(await grips.filter({ visible: true }).count(), 4);
      const corner = await body.locator('.canvas-model-grip[data-corner="nw"]').boundingBox();
      await modelPage.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
      await modelPage.mouse.down();
      await modelPage.mouse.move(corner.x + corner.width / 2 + 68, corner.y + corner.height / 2 + 35, { steps: 6 });
      const shrunk = await image.boundingBox();
      assert.ok(shrunk.width < placed.width - 35);
      assert.ok(Math.abs(shrunk.width / shrunk.height - placed.width / placed.height) < 0.002);
      assert.ok(Math.abs(shrunk.x + shrunk.width - placed.x - placed.width) < 2);
      assert.ok(Math.abs(shrunk.y + shrunk.height - placed.y - placed.height) < 2);
      assert.equal(await modelPage.evaluate(() => nodes[0].canvasModels[0].scale), undefined);
      await modelPage.mouse.up();
      const displaySize = await modelPage.evaluate(() => nodes[0].canvasModels[0].scale);
      assert.ok(displaySize > 0 && displaySize < 1);
      assert.equal(await geometry(), originalGeometry);
      assert.deepEqual(await modelPage.evaluate(() => [nodes[0].innerPanX || 0, nodes[0].innerPanY || 0]), originalPan);
      await modelPage.locator('#tbUndo').click();
      assert.ok(Math.abs((await image.boundingBox()).width - placed.width) < 2);
      await modelPage.locator('#tbRedo').click();
      assert.ok(Math.abs((await image.boundingBox()).width - shrunk.width) < 2);

      await modelPage.mouse.dblclick(...await atSolid(1));
      await editor.waitFor();
      assert.equal(await tool('Box').getAttribute('aria-pressed'), 'true');
      await tool('Done').click();
      const boundingBody = await body.boundingBox();
      const cx = boundingBody.x + 19, cy = boundingBody.y + 24;
      await modelPage.mouse.move(cx, cy);
      await modelPage.mouse.down();
      await modelPage.mouse.move(cx + 30, cy + 12, { steps: 4 });
      await modelPage.mouse.up();
      assert.notDeepEqual(await modelPage.evaluate(() => [nodes[0].innerPanX || 0, nodes[0].innerPanY || 0]), originalPan);

      const placement = await modelPage.evaluate(() => {
        const map = JSON.parse(MindMap.prepareJmmSave().content);
        const offset = map.nodes[0].canvasModels[0].offset;
        loadJsonData(map);
        nodes[0].setRolled(false, { animate: false });
        return offset;
      });
      assert.ok(placement?.every(value => value > 0));
      await image.waitFor();
      await image.evaluate(img => img.decode());
      assert.deepEqual(await modelPage.evaluate(() => nodes[0].canvasModels[0].offset), placement);
      assert.equal(await modelPage.evaluate(() => nodes[0].canvasModels[0].scale), displaySize);
      assert.equal(await geometry(), originalGeometry);
      await modelPage.mouse.dblclick(...await atSolid(2));
      await editor.waitFor();
      assert.equal(await tool('Sphere').getAttribute('aria-pressed'), 'true');
      assert.deepEqual(errors, []);
    } finally {
      await modelPage.close();
    }
  });

  test('one Canvas supports separate models and scoped moves, rotations and solids', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 1200, height: 850 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 3, name: 'Independent 3D models', nodes: [
          { id: 900, titleHtml: 'Two models', bodyType: 'canvas', rolledUp: false, bodyW: 590, bodyH: 410,
            canvasModelOffset: [-127, 19], canvasModelScale: 0.51,
            canvasModel: { solids: [{
              id: 1, kind: 'box', name: 'Original box', size: [30, 24, 20], scale: [1, 1, 1],
              position: [0, 0, 0], rotation: [0, 0, 0]
            }] } }
        ] });
        selectAndPan(nodes[0]);
      });
      const models = () => page.evaluate(() => nodes[0].canvasModels);
      const original = (await models())[0];
      assert.deepEqual(original.offset, [-127, 19]);
      assert.equal(original.scale, 0.51);
      const display = id => page.locator('.canvas-model-display[data-model-id="' + id + '"]');
      const previews = page.getByRole('img', { name: '3D model', exact: true });
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const button = name => editor.getByRole('button', { name, exact: true });
      const picker = editor.getByLabel('3D model', { exact: true });
      const type = editor.getByLabel('3D shape', { exact: true });
      await page.locator('.canvas-viewport').getByRole('button', { name: '3D modeling', exact: true }).click();
      await button('New model').click();
      assert.equal(await picker.inputValue(), '');
      assert.deepEqual(await models(), [original]);

      await type.selectOption('cylinder');
      await button('Add 3D shape').click();
      assert.equal(await picker.inputValue(), '2');
      await type.selectOption('sphere');
      await button('Add 3D shape').click();
      await button('Remove solid').click();
      assert.deepEqual((await models())[1].model.solids.map(solid => solid.kind), ['cylinder']);
      await type.selectOption('box');
      await button('Add 3D shape').click();
      await button('Box').click();
      await button('Subtract').click();
      assert.equal((await models())[1].model.solids.at(-1).operation, 'subtract');

      await button('Rotate model in 3D').click();
      await editor.getByLabel('Model rotation X (°)', { exact: true }).fill('30');
      await button('Apply model rotation').click();
      assert.equal((await models())[1].model.solids.at(-1).rotation[0], 30);
      assert.deepEqual((await models())[0], original);

      await button('Front').click();
      const move = editor.locator('.modeling-move-handle circle');
      const moveBox = await move.boundingBox();
      const moveX = moveBox.x + moveBox.width / 2, moveY = moveBox.y + moveBox.height / 2;
      await page.mouse.move(moveX, moveY);
      await page.mouse.down();
      await page.mouse.move(moveX + 45, moveY + 5, { steps: 6 });
      await page.mouse.up();
      await editor.getByText('Solid moved.', { exact: true }).waitFor();
      assert.ok((await models())[1].model.solids.at(-1).position[0] > 0);
      assert.deepEqual((await models())[0], original);

      await picker.selectOption('1');
      assert.equal(await button('Original box').getAttribute('aria-pressed'), 'true');
      await picker.selectOption('2');
      await button('Done').click();
      await previews.nth(1).waitFor();
      assert.equal(await previews.count(), 2);
      await previews.nth(1).evaluate(img => img.decode());
      const moveHandle = display(2).locator('[data-action="move"]');
      const target = await moveHandle.boundingBox();
      const hx = target.x + target.width / 2, hy = target.y + target.height / 2;
      await page.mouse.move(hx, hy);
      await page.mouse.down();
      await page.mouse.move(hx - 30, hy + 19, { steps: 5 });
      await page.mouse.up();
      const placed = (await models())[1];
      assert.deepEqual((await models())[0], original);
      assert.notDeepEqual(placed.offset, [0, 0]);

      const rotate = await display(2).locator('[data-action="rotate"]').boundingBox();
      const center = await display(2).evaluate(display => MindMap.canvasModelFrameGeometry(display));
      const rx = rotate.x + rotate.width / 2, ry = rotate.y + rotate.height / 2;
      const theta = Math.PI / 5, x = rx - center.x, y = ry - center.y;
      await page.mouse.move(rx, ry);
      await page.mouse.down();
      await page.mouse.move(center.x + x * Math.cos(theta) - y * Math.sin(theta),
        center.y + x * Math.sin(theta) + y * Math.cos(theta), { steps: 5 });
      await page.mouse.up();
      const rotated = await models();
      assert.ok(Math.abs(rotated[1].angle - 36) < 2);
      assert.deepEqual(rotated[1].model, placed.model);
      assert.deepEqual(rotated[0], original);

      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      const openPicker = page.waitForEvent('filechooser');
      await page.locator('#tbBack').click();
      await page.getByRole('button', { name: 'Import JMM' }).click();
      await (await openPicker).setFiles({ name: 'Independent 3D models.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.canvasModels?.length === 2);
      assert.deepEqual(await models(), rotated);
      await page.evaluate(() => {
        nodes[0].setRolled(false, { animate: false });
        selectAndPan(nodes[0]);
      });
      await display(2).getByRole('img').evaluate(img => img.decode());
      const point = await display(2).evaluate(display => {
        const { left, top, width, height } = display.firstElementChild.getBoundingClientRect();
        for (let i = 2; i < 18; i++) {
          for (let j = 2; j < 18; j++) {
            const x = left + width * i / 20, y = top + height * j / 20;
            const target = document.elementFromPoint(x, y);
            if (MindMap.pickCanvasModelAt(nodes[0], x, y)?.id === 2
                && target?.closest('.node') === nodes[0].el && !target.closest(NOTE_GESTURE_CONTROLS)) return [x, y];
          }
        }
        throw new Error('Second model has no exposed pixels');
      });
      await page.mouse.dblclick(...point);
      assert.equal(await picker.inputValue(), '2');
      await button('Remove model').click();
      assert.deepEqual(await models(), [original]);
      await button('Undo').click();
      assert.deepEqual(await models(), rotated);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('the Slicer splits a solid into a formula-driven grid and preserves it in JMM and STL', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 393, height: 840 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(12000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 9, name: 'Slicing grid', nodes: [
          { id: 981, titleHtml: 'Slicing grid', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
            canvasModels: [{ id: 1, model: { solids: [{ id: 1, name: 'Blank', kind: 'box',
              position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], size: [12, 8, 6] }] } }] },
          { id: 982, parentId: 981, titleHtml: '2', name: 'gap' },
          { id: 983, parentId: 981, titleHtml: '5', name: 'interval' }
        ] });
        selectAndPan(nodes[0]);
      });
      const open = () => page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const sheet = editor.locator('.modeling-sheet');
      const field = name => sheet.getByLabel(name, { exact: true });
      const data = () => page.evaluate(() => nodes[0].canvasModels[0].model.solids);

      async function exportGrid() {
        await tool('Model tools').tap();
        await tool('Export STL').tap();
        const [download] = await Promise.all([page.waitForEvent('download'), tool('Save STL').tap()]);
        const stl = await readFile(await download.path());
        const count = stl.readUInt32LE(80);
        assert.equal(stl.length, 84 + count * 50);
        const coordinates = Array.from({ length: 3 }, () => new Set());
        let volume = 0;
        for (let i = 0; i < count; i++) {
          const triangle = [0, 1, 2].map(vertex => [0, 1, 2].map(axis => {
            const value = stl.readFloatLE(96 + i * 50 + vertex * 12 + axis * 4);
            coordinates[axis].add(Number(value.toFixed(4)));
            return value;
          }));
          const [[ax, ay, az], [bx, by, bz], [cx, cy, cz]] = triangle;
          volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
        }
        await tool('Close').tap();
        return { x: [...coordinates[0]].sort((a, b) => a - b), y: [...coordinates[1]].sort((a, b) => a - b),
          volume: Number(volume.toFixed(3)) };
      }

      await open();
      await tool('Slicer').tap();
      await field('Slice mode').selectOption('interval');
      await field('X interval').fill('=SUM($step, LET($step,$interval))/2');
      await field('X gap').fill('$gap');
      await field('Y interval').fill('4 mm');
      await field('Y gap').fill('1');
      await tool('Slice solid').tap();
      await editor.getByText('Solid sliced.', { exact: true }).waitFor();
      const [source, sliced] = await data();
      assert.equal(sliced.source, source.id);
      assert.deepEqual(sliced.slice.intervals, [5, 4, 0]);
      assert.deepEqual(sliced.slice.gaps.slice(0, 2), [2, 1]);
      assert.equal(await page.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content).schemaVersion), 10);
      assert.deepEqual(await exportGrid(), { x: [-6, -1, 1, 6, 8, 10], y: [-4, 0, 1, 5], volume: 576 });

      await tool('Done').tap();
      await page.evaluate(() => {
        nodes[1].titleHtml = '3';
        nodes[2].titleHtml = '4';
        renderMapLayout(true, true);
      });
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => loadJsonData({ schemaVersion: 9, nodes: [{ id: 985, titleHtml: 'Empty test map' }] }));
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').tap();
      await page.getByRole('button', { name: 'Import JMM' }).tap();
      await (await chooser).setFiles({ name: 'Slicing grid.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.id === 981);
      await page.evaluate(() => selectAndPan(nodes[0]));
      await open();
      assert.deepEqual(await exportGrid(), { x: [-6, -2, 1, 5, 8, 12], y: [-4, 0, 1, 5], volume: 576 });
      await tool('Slicer').tap();
      assert.equal(await field('X interval').inputValue(), '=SUM($step, LET($step,$interval))/2');
      assert.equal(await field('X gap').inputValue(), '$gap');
      await field('X gap').fill('0');
      await tool('Apply changes').tap();
      assert.deepEqual(await exportGrid(), { x: [-6, 6], y: [-4, 0, 1, 5], volume: 576 });

      await tool('Model tools').tap();
      await tool('Solids and coordinates').tap();
      await tool('Remove solid').tap();
      assert.deepEqual(await exportGrid(), { x: [-6, 6], y: [-4, 4], volume: 576 });
    } finally {
      await page.close();
    }
  });

  test('the Slicer uses equal counts and multiple source faces with offset or removed gaps', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 840, height: 800 } });
    preview.setDefaultTimeout(12000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 9, name: 'Multiple slice planes', nodes: [
          { id: 988, titleHtml: 'Blank', bodyType: 'model3d', rolledUp: false, bodyW: 286, bodyH: 252,
            canvasModels: [{ id: 1, model: { solids: [{ id: 1, name: 'Blank', kind: 'box',
              position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], size: [3.5, 8, 6] }] } }] }
        ] });
        selectAndPan(nodes[0]);
      });
      const open = () => preview.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).click();
      const editor = preview.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const field = name => editor.locator('.modeling-sheet').getByLabel(name, { exact: true });
      const savedSlice = () => preview.evaluate(() => nodes[0].canvasModels[0].model.solids.at(-1).slice);
      async function exportShape() {
        await tool('Model tools').click();
        await tool('Export STL').click();
        const [download] = await Promise.all([preview.waitForEvent('download'), tool('Save STL').click()]);
        const stl = await readFile(await download.path());
        await tool('Close').click();
        const axes = Array.from({ length: 3 }, () => new Set());
        let volume = 0;
        for (let i = 0; i < stl.readUInt32LE(80); i++) {
          const [[ax, ay, az], [bx, by, bz], [cx, cy, cz]] = [0, 1, 2].map(vertex => [0, 1, 2].map(axis => {
            const coordinate = stl.readFloatLE(96 + i * 50 + vertex * 12 + axis * 4);
            axes[axis].add(Number(coordinate.toFixed(4)));
            return coordinate;
          }));
          volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
        }
        return { axes: axes.map(values => [...values].sort((a, b) => a - b)), volume: Number(volume.toFixed(3)) };
      }
      await open();
      await tool('Slicer').click();
      await field('X count').fill('=SUM(5,5)');
      await field('X gap').fill('.1');
      await tool('Slice solid').click();
      const offset = await exportShape();
      assert.equal(offset.volume, 168);
      assert.deepEqual(offset.axes[0], Array.from({ length: 10 }, (_, i) =>
        [-1.75 + i * .45, -1.4 + i * .45]).flat().map(value => Number(value.toFixed(4))));
      await tool('Slicer').click();
      assert.equal(await field('X count').inputValue(), '=SUM(5,5)');
      await field('Spacing').selectOption('cut');
      await tool('Apply changes').click();
      const cut = await exportShape();
      assert.equal(cut.volume, 124.8);
      assert.deepEqual(cut.axes[0], Array.from({ length: 10 }, (_, i) =>
        [-1.75 + i * .36, -1.49 + i * .36]).flat().map(value => Number(value.toFixed(4))));

      await tool('Slicer').click();
      await field('Slice mode').selectOption('face');
      const stage = editor.locator('.modeling-stage canvas');
      const pick = async direction => {
        await tool('Add slice plane').click();
        await tool(direction).click();
        await preview.waitForTimeout(480);
        const box = await stage.boundingBox();
        await stage.click({ position: { x: box.width / 2, y: box.height / 2 } });
        await editor.getByText('Slice plane selected.', { exact: true }).waitFor();
      };
      await pick('Right');
      await field('Plane 1 slice width').fill('1.1');
      await field('Plane 1 gap').fill('.25');
      await pick('Top');
      await field('Plane 2 slice width').fill('2');
      await field('Plane 2 gap').fill('.5');
      await tool('Apply changes').click();
      const faces = await savedSlice();
      assert.equal(faces.mode, 'face');
      assert.ok(faces.planes[0].normal[0] > .999);
      assert.ok(faces.planes[1].normal[2] > .999);
      assert.equal((await exportShape()).volume, 120);
      await tool('Done').click();
      await preview.evaluate(() => {
        const saved = JSON.parse(MindMap.prepareJmmSave().content);
        if (saved.schemaVersion !== 12) throw new Error('Expected schema 12 for face slicing');
        loadJsonData(saved);
        selectAndPan(nodes[0]);
      });
      assert.deepEqual(await savedSlice(), faces);
      await open();
      assert.equal((await exportShape()).volume, 120);
    } finally {
      await preview.close();
    }
  });

  test('3D editor exports whole and selected STL meshes with live cuts and round-trips the finished model', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 460, height: 850 },
      isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    page.setDefaultTimeout(15000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      const original = await page.evaluate(() => {
        const pose = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
        loadJsonData({ schemaVersion: 9, nodes: [
          { id: 918, titleHtml: 'Finished assembly', bodyType: 'model3d', rolledUp: false, bodyW: 300, bodyH: 260,
            canvasModels: [{ id: 1, model: { solids: [
              { ...pose, id: 1, kind: 'box', name: 'Base', size: [20, 16, 12] },
              { ...pose, id: 2, kind: 'box', name: 'Overlapping block', size: [12, 16, 12], position: [12, 0, 0] },
              { ...pose, id: 3, kind: 'box', name: 'Separate rotated block', size: [8, 10, 10],
                position: [34, 0, 0], rotation: [0, 0, 90] },
              { ...pose, id: 4, kind: 'box', name: 'Cutter', size: [6, 4, 20], cutTarget: 1 },
              { ...pose, id: 5, kind: 'sketch', name: 'Reference profile', profile: [[70,70],[76,70],[76,76],[70,76]],
                sketch: { tool: 'corner', origin: [70, 70], size: [6, 6], unit: 'mm' } }
            ] } }]
          },
          { id: 919, parentId: 918, titleHtml: 'Reimport STL', bodyType: 'model3d', rolledUp: false, bodyW: 300, bodyH: 260 }
        ] });
        selectAndPan(nodes[0]);
        return nodes[0].canvasModels;
      });
      const open = () => page.locator('.node.selected > .body .model-node-view')
        .getByRole('button', { name: '3D modeling', exact: true }).tap();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = name => editor.getByRole('button', { name, exact: true });
      const more = async name => { await tool('Model tools').tap(); await tool(name).tap(); };
      const scope = editor.getByLabel('Export scope');
      async function save() {
        const [download] = await Promise.all([page.waitForEvent('download'), tool('Save STL').tap()]);
        return { filename: download.suggestedFilename(), bytes: await readFile(await download.path()) };
      }
      function inspect(bytes) {
        const triangles = bytes.readUInt32LE(80);
        assert.ok(triangles > 0 && 84 + 50 * triangles === bytes.length);
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        let volume = 0;
        for (let i = 0; i < triangles; i++) {
          const points = Array.from({ length: 3 }, (_, j) => [0, 1, 2].map(axis => bytes.readFloatLE(96 + i * 50 + j * 12 + axis * 4)));
          for (const point of points) point.forEach((value, axis) => {
            min[axis] = Math.min(min[axis], value);
            max[axis] = Math.max(max[axis], value);
          });
          const [[ax, ay, az], [bx, by, bz], [cx, cy, cz]] = points;
          volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
        }
        return { min, max, volume: Math.round(volume) };
      }
      await open();
      await more('Export STL');
      assert.equal(await scope.inputValue(), 'whole');
      const whole = await save();
      assert.equal(whole.filename, 'Finished assembly.stl');
      assert.deepEqual(inspect(whole.bytes), { min: [-10, -8, -6], max: [39, 8, 6], volume: 5888 });

      await more('Solids and coordinates');
      await tool('Base').tap();
      await more('Export STL');
      await scope.selectOption('1');
      const selected = await save();
      assert.equal(selected.filename, 'Base.stl');
      assert.deepEqual(inspect(selected.bytes), { min: [-10, -8, -6], max: [10, 8, 6], volume: 3552 });
      assert.deepEqual(await page.evaluate(() => nodes[0].canvasModels), original);
      await tool('Done').tap();

      await page.evaluate(() => selectAndPan(nodes[1]));
      await open();
      const chooser = page.waitForEvent('filechooser');
      await tool('Import STL').tap();
      await (await chooser).setFiles({ name: whole.filename, mimeType: 'model/stl', buffer: whole.bytes });
      assert.equal(await editor.getByLabel('Import scale').inputValue(), '1');
      await editor.getByRole('checkbox', { name: 'Center mesh in model' }).uncheck();
      await tool('Import mesh').tap();
      await editor.getByText('Finished assembly added.', { exact: true }).waitFor();
      await more('Solids and coordinates');
      await editor.getByText('Volume 5,888 units³', { exact: true }).waitFor();
    } finally {
      await page.close();
    }
  });

  test('Android stages the 3D editor STL for the native file picker', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 760, height: 800 } });
    try {
      await page.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:save-image-export/${owner.id}`;', 'window.stlExportNode = owner.id;');
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 9, nodes: [{ id: 920, titleHtml: 'Android model', bodyType: 'model3d', rolledUp: false,
          canvasModels: [{ id: 1, model: { solids: [{ id: 1, name: 'Box', kind: 'box', size: [10, 20, 30],
            position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }] } }] }] });
        selectAndPan(nodes[0]);
      });
      await page.locator('.model-node-view').getByRole('button', { name: '3D modeling', exact: true }).click();
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      for (const name of ['Model tools', 'Export STL', 'Save STL']) {
        await editor.getByRole('button', { name, exact: true }).click();
      }
      await page.waitForFunction(() => window.stlExportNode === 920);
      const staged = await page.evaluate(() => {
        const metadata = MindMap.prepareNativeImageExport(window.stlExportNode);
        const data = MindMap.readNativeExportChunk(0);
        MindMap.clearNativeExport();
        return { metadata, data };
      });
      assert.equal(staged.metadata.filename, 'Android model.stl');
      assert.equal(staged.metadata.mimeType, 'model/stl');
      const bytes = Buffer.from(staged.data, 'base64');
      assert.equal(bytes.readUInt32LE(80), 12);
      assert.equal(staged.metadata.size, 84 + 12 * 50);
      assert.equal(bytes.length, staged.metadata.size);
      assert.equal(await editor.isVisible(), true);
    } finally {
      await page.close();
    }
  });

  test('meter-scale STL is framed in the 3D editor on import and reopening', async () => {
    const page = await browser.newPage({ offline: true, isMobile: true, hasTouch: true, viewport: { width: 393, height: 840 } });
    page.setDefaultTimeout(10000);
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 3, nodes: [
          { id: 916, titleHtml: 'CAD export', bodyType: 'model3d', rolledUp: false, bodyW: 300, bodyH: 260 }
        ] });
        selectAndPan(nodes[0]);
      });
      const open = page.locator('.model-node-view').getByRole('button', { name: '3D modeling' });
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const stage = editor.locator('.modeling-stage canvas');
      const visibleSurface = async () => {
        const pixels = await stage.screenshot();
        return page.evaluate(async png => {
          const bitmap = await createImageBitmap(new Blob([Uint8Array.from(png)], { type: 'image/png' }));
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const context = canvas.getContext('2d');
          context.drawImage(bitmap, 0, 0);
          bitmap.close();
          const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
          let area = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i] < 130 && data[i + 1] > data[i] + 18 && data[i + 2] > data[i] + 32) area++;
          }
          return area / (data.length / 4);
        }, [...pixels]);
      };
      const bytes = Buffer.from([
        'solid Metric sample', 'facet normal 0 0 1', 'outer loop',
        'vertex 1 2 3', 'vertex 1.04 2 3', 'vertex 1 2.026 3.013',
        'endloop', 'endfacet', 'endsolid Metric sample'
      ].join('\n'));
      await open.tap();
      const chooser = page.waitForEvent('filechooser');
      await editor.getByRole('button', { name: 'Import STL' }).tap();
      await (await chooser).setFiles({ name: 'Metric sample.stl', mimeType: 'application/sla', buffer: bytes });
      assert.equal(await editor.getByLabel('Import scale').inputValue(), 'fit');
      await editor.locator('.modeling-sheet').getByRole('button', { name: 'Import mesh', exact: true }).tap();
      await editor.getByText('Metric sample added.', { exact: true }).waitFor();
      assert.ok(await visibleSurface() > 0.03, 'The STL should be visible on import');
      const scale = await page.evaluate(() => nodes[0].canvasModels[0].model.solids[0].scale[0]);
      assert.equal(scale, 1000);
      await editor.getByRole('button', { name: 'Done' }).tap();
      await page.getByRole('img', { name: '3D model' }).evaluate(img => img.decode());
      await open.tap();
      await stage.waitFor();
      assert.ok(await visibleSurface() > 0.03, 'The STL should remain visible when reopening the editor');
    } finally {
      await page.close();
    }
  });

  test('Canvas X Y Z handles rotate a selected model with a live undoable preview', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 1180, height: 850 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        const box = (id, offset, size) => ({
          id, offset, scale: 0.55, angle: 18, viewDirection: [0, -1, 0],
          model: { solids: [{ id: 1, kind: 'box', name: 'Box', size, scale: [1, 1, 1], position: [0, 0, 0], rotation: [0, 0, 0] }] }
        });
        loadJsonData({ schemaVersion: 3, name: 'Canvas rotation', nodes: [
          { id: 997, titleHtml: 'Rotate on Canvas', bodyType: 'canvas', rolledUp: false, bodyW: 580, bodyH: 390,
            canvasModels: [box(1, [-98, 7], [34, 20, 12]), box(2, [135, 5], [19, 13, 21])] }
        ] });
        selectAndPan(nodes[0]);
      });
      const display = page.locator('.canvas-model-display[data-model-id="1"]');
      const image = display.getByRole('img');
      const other = page.locator('.canvas-model-display[data-model-id="2"]').getByRole('img');
      await image.evaluate(img => img.decode());
      await other.evaluate(img => img.decode());
      const records = () => page.evaluate(() => nodes[0].canvasModels);
      const [initial, neighbor] = await records();
      const src = await image.getAttribute('src');
      const otherSrc = await other.getAttribute('src');
      const center = await display.evaluate(item => {
        const { x, y } = MindMap.canvasModelFrameGeometry(item);
        return [x, y];
      });
      await page.mouse.click(...center);
      const count = () => page.evaluate(() => history.undo.length);
      const startDrag = async axis => {
        const handle = display.getByRole('button', { name: 'Rotate model around ' + axis, exact: true });
        const box = await handle.boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 42, y, { steps: 7 });
        await display.locator('.canvas-model-live').waitFor();
      };

      for (const [index, axis] of ['X', 'Y', 'Z'].entries()) {
        const edits = await count();
        await startDrag(axis);
        assert.equal(await count(), edits);
        assert.deepEqual(await records(), [initial, neighbor]);
        assert.notEqual(await display.locator('.canvas-model-live').evaluate(canvas => canvas.toDataURL()), src);
        await page.mouse.up();
        await display.locator('.canvas-model-live').waitFor({ state: 'detached' });
        await page.waitForFunction(original => document.querySelector('[data-model-id="1"] img')?.src !== original, src);
        const [rotated, untouched] = await records();
        const expected = [0, 0, 0];
        expected[index] = 42;
        assert.deepEqual(rotated.model.solids[0].rotation, expected);
        assert.deepEqual(rotated.viewDirection, initial.viewDirection);
        assert.equal(rotated.angle, initial.angle);
        assert.deepEqual(rotated.offset, initial.offset);
        assert.deepEqual(untouched, neighbor);
        assert.equal(await other.getAttribute('src'), otherSrc);
        assert.equal(await count(), edits + 1);
        assert.equal(await page.locator('#canvasModeler').count(), 0);
        await page.locator('#tbUndo').click();
        assert.deepEqual(await records(), [initial, neighbor]);
        await page.waitForFunction(original => document.querySelector('[data-model-id="1"] img')?.src === original, src);
      }

      await startDrag('Y');
      await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.equal(await display.locator('.canvas-model-live').count(), 0);
      assert.deepEqual(await records(), [initial, neighbor]);
      assert.equal(await image.getAttribute('src'), src);
      await page.locator('#tbRedo').click();
      const restored = await records();
      assert.equal(restored[0].model.solids[0].rotation[2], 42);

      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      const picker = page.waitForEvent('filechooser');
      await page.locator('#tbBack').click();
      await page.getByRole('button', { name: 'Import JMM' }).click();
      await (await picker).setFiles({ name: 'Canvas rotation.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.canvasModels?.[0]?.model.solids[0].rotation[2] === 42);
      assert.deepEqual(await records(), JSON.parse(JSON.stringify(restored)));
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('Canvas preview shows the 3D viewpoint and rotation saved by Done', async () => {
    const page = await browser.newPage({ offline: true, viewport: { width: 1100, height: 820 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(() => {
        loadJsonData({ schemaVersion: 3, name: 'Saved angle', nodes: [
          { id: 910, titleHtml: 'Orientation', bodyType: 'canvas', rolledUp: false, bodyW: 420, bodyH: 330 }
        ] });
        selectAndPan(nodes[0]);
      });
      const open = page.locator('.canvas-viewport').getByRole('button', { name: '3D modeling', exact: true });
      const editor = page.getByRole('dialog', { name: '3D modeling' });
      const tool = label => editor.getByRole('button', { name: label, exact: true });
      const record = () => page.evaluate(() => nodes[0].canvasModels[0]);
      const image = page.getByRole('img', { name: '3D model', exact: true });
      const preview = async earlier => {
        if (earlier) {
          await page.waitForFunction(src => document.querySelector('.canvas-model-preview')?.src !== src, earlier);
        }
        return image.evaluate(async img => {
          await img.decode();
          return { src: img.src, aspect: img.naturalWidth / img.naturalHeight };
        });
      };

      await page.evaluate(() => MindMap.openCanvasModeler(nodes[0]));
      await tool('Add 3D shape').click();
      await tool('Done').click();
      const orbit = await preview();
      const originalGeometry = (await record()).model;

      await open.click();
      await tool('Front').click();
      await tool('Fit').click();
      await tool('Done').click();
      const front = await preview(orbit.src);
      assert.ok(Math.abs(front.aspect - 1.5) < 0.045);
      assert.deepEqual((await record()).model, originalGeometry);
      assert.ok((await record()).viewDirection[1] < -0.999);
      await page.locator('#tbUndo').click();
      assert.equal((await preview(front.src)).src, orbit.src);
      await page.locator('#tbRedo').click();
      assert.equal((await preview(orbit.src)).src, front.src);

      await open.click();
      const stage = await editor.locator('.modeling-stage canvas').boundingBox();
      await page.mouse.move(stage.x + 12, stage.y + 18);
      await page.mouse.down();
      await page.mouse.move(stage.x + 102, stage.y + 63, { steps: 5 });
      await page.mouse.up();
      await tool('Done').click();
      const draggedView = await preview(front.src);
      assert.deepEqual((await record()).model, originalGeometry);
      assert.ok(Math.abs((await record()).viewDirection[0]) > 0.2);
      await page.locator('#tbUndo').click();
      assert.equal((await preview(draggedView.src)).src, front.src);

      await open.click();
      await tool('Extrude profile').click();
      await tool('Done').click();
      assert.equal((await preview()).src, front.src);
      assert.deepEqual((await record()).model, originalGeometry);

      await open.click();
      await editor.getByLabel('Rotation Z (°)', { exact: true }).fill('90');
      await tool('Done').click();
      const turned = await preview(front.src);
      assert.deepEqual((await record()).model.solids[0].rotation, [0, 0, 90]);
      assert.ok(Math.abs(turned.aspect - 1.2) < 0.045);

      await open.click();
      await tool('Rotate model in 3D').click();
      await editor.getByLabel('Model rotation Y (°)', { exact: true }).fill('90');
      await tool('Done').click();
      const assembly = await preview(turned.src);
      assert.ok(Math.abs(assembly.aspect - 1 / 1.2) < 0.045);

      const saved = JSON.parse(JSON.stringify(await record()));
      const archive = await readFile(await (await downloadMapArchive(page)).path());
      await page.reload();
      const chooser = page.waitForEvent('filechooser');
      await page.locator('#tbBack').click();
      await page.getByRole('button', { name: 'Import JMM' }).click();
      await (await chooser).setFiles({ name: 'Saved angle.jmm', mimeType: 'application/zip', buffer: archive });
      await page.waitForFunction(() => nodes[0]?.canvasModels?.[0]?.viewDirection);
      await page.evaluate(() => nodes[0].setRolled(false, { animate: false }));
      assert.deepEqual(await record(), saved);
      const reopened = await preview();
      assert.ok(Math.abs(reopened.aspect - assembly.aspect) < 0.002);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });

  test('Canvas rotation handles preview each axis and save one undoable edit', async () => {
    const modelPage = await browser.newPage({ offline: true, viewport: { width: 1100, height: 800 } });
    modelPage.setDefaultTimeout(8000);
    const errors = [];
    modelPage.on('pageerror', error => errors.push(error.message));
    try {
      await modelPage.goto(MAP_URL);
      await modelPage.evaluate(() => {
        loadJsonData({ schemaVersion: 3, nodes: [{ id: 536, titleHtml: 'Rotation handles', bodyType: 'canvas', rolledUp: false }] });
        select(nodes[0], { part: 'body' });
      });
      const dialog = modelPage.getByRole('dialog', { name: '3D modeling' });
      const button = name => dialog.getByRole('button', { name, exact: true });
      const angle = axis => dialog.getByLabel('Rotation ' + axis + ' (°)', { exact: true });
      const saved = () => modelPage.evaluate(() => nodes[0].canvasModels[0].model.solids[0].rotation);
      const ring = axis => dialog.locator('.modeling-rotation-hit[data-axis="' + axis + '"]');
      const gesture = axis => ring(axis).evaluate(path => {
        const rect = path.ownerSVGElement.getBoundingClientRect();
        const length = path.getTotalLength();
        const at = distance => {
          const point = path.getPointAtLength(distance % length);
          return [point.x + rect.left, point.y + rect.top];
        };
        for (let fraction = 0.03; fraction < 0.95; fraction += 0.025) {
          const start = at(length * fraction);
          const end = at(length * (fraction + 0.055));
          if (document.elementFromPoint(...start) === path && Math.hypot(end[0] - start[0], end[1] - start[1]) > 14) {
            return { start, end };
          }
        }
        throw new Error('No exposed arc for ' + path.dataset.axis);
      });
      const startDrag = async axis => {
        const { start, end } = await gesture(axis);
        await modelPage.mouse.move(...start);
        await modelPage.mouse.down();
        await modelPage.mouse.move(...end, { steps: 5 });
      };

      await modelPage.evaluate(() => MindMap.openCanvasModeler(nodes[0]));
      await button('Add 3D shape').click();
      const name = dialog.getByLabel('Name', { exact: true });
      await name.fill('Pending name');

      for (const [idx, axis] of ['X', 'Y', 'Z'].entries()) {
        await startDrag(axis);
        const preview = Number(await angle(axis).inputValue());
        assert.ok(Math.abs(preview) > 1, 'No rotation preview for ' + axis);
        assert.deepEqual(await saved(), [0, 0, 0]);
        await modelPage.mouse.up();
        const expected = [0, 0, 0];
        expected[idx] = preview;
        assert.deepEqual(await saved(), expected);
        assert.equal(await name.inputValue(), idx === 0 ? 'Pending name' : 'Box');
        await button('Undo').click();
        assert.deepEqual(await saved(), [0, 0, 0]);
        await button('Redo').click();
        assert.deepEqual(await saved(), expected);
        await button('Undo').click();
        assert.deepEqual(await saved(), [0, 0, 0]);
      }

      await button('Top').click();
      await angle('Z').fill('22.375');
      await startDrag('Z');
      assert.notEqual(await angle('Z').inputValue(), '22.375');
      await modelPage.keyboard.press('Escape');
      await modelPage.mouse.up();
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await angle('Z').inputValue(), '22.375');
      assert.deepEqual(await saved(), [0, 0, 0]);
      await button('Apply changes').click();
      assert.deepEqual(await saved(), [0, 0, 22.375]);

      await button('Orbit').click();
      const beforeOrbit = await ring('Z').getAttribute('d');
      const canvas = await dialog.locator('.modeling-stage canvas').boundingBox();
      await modelPage.mouse.move(canvas.x + 12, canvas.y + 12);
      await modelPage.mouse.down();
      await modelPage.mouse.move(canvas.x + 105, canvas.y + 57, { steps: 4 });
      await modelPage.mouse.up();
      assert.notEqual(await ring('Z').getAttribute('d'), beforeOrbit);
      assert.deepEqual(await saved(), [0, 0, 22.375]);

      await button('Extrude profile').click();
      assert.equal(await dialog.locator('.modeling-rotation-handles').isVisible(), false);
      await button('Cancel').click();
      assert.equal(await dialog.locator('.modeling-rotation-handles').isVisible(), true);
      await button('Done').click();
      await dialog.waitFor({ state: 'hidden' });
      await modelPage.evaluate(() => { nodes[0].bodyMode = 'view'; });
      await modelPage.evaluate(() => MindMap.openCanvasModeler(nodes[0]));
      assert.equal(await dialog.locator('.modeling-rotation-handles').isVisible(), false);
      assert.deepEqual(errors, []);
    } finally {
      await modelPage.close();
    }
  });

  test('Canvas modeling rotates solids, evaluates Booleans and keeps STL assets in JMM', async () => {
    const modelPage = await browser.newPage({ offline: true });
    modelPage.setDefaultTimeout(10000);
    const errors = [];
    const remoteRequests = [];
    modelPage.on('pageerror', error => errors.push(error.message));
    modelPage.on('request', request => {
      if (/^https?:/.test(request.url())) remoteRequests.push(request.url());
    });
    try {
      await modelPage.goto(MAP_URL);
      await modelPage.evaluate(() => {
        loadJsonData({ schemaVersion: 3, name: 'Canvas models', nodes: [
          { id: 7762, titleHtml: '3D Canvas', bodyType: 'canvas', rolledUp: false, bodyW: 350, bodyH: 300 }
        ] });
        select(nodes[0], { part: 'body' });
      });
      const dialog = modelPage.getByRole('dialog', { name: '3D modeling' });
      const tool = name => dialog.getByRole('button', { name, exact: true });
      const status = () => dialog.getByRole('status').textContent();
      const open = modelPage.locator('#tbModel3d');
      const model = () => modelPage.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content).nodes[0].canvasModels[0].model);
      const downloadSTL = async () => {
        const [download] = await Promise.all([modelPage.waitForEvent('download'), tool('Save STL').click()]);
        return readFile(await download.path());
      };
      const boundsInSTL = bytes => {
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        for (let triangle = 0; triangle < bytes.readUInt32LE(80); triangle++) {
          for (let vertex = 0; vertex < 3; vertex++) {
            for (let axis = 0; axis < 3; axis++) {
              const value = bytes.readFloatLE(96 + triangle * 50 + vertex * 12 + axis * 4);
              min[axis] = Math.min(value, min[axis]);
              max[axis] = Math.max(value, max[axis]);
            }
          }
        }
        return max.map((value, axis) => Math.round(value - min[axis]));
      };
      await modelPage.evaluate(() => MindMap.openCanvasModeler(nodes[0]));
      await tool('Add 3D shape').click();
      assert.match(await dialog.innerText(), /Volume 14[,.]400 units³/);

      for (const [rotated, bounds] of [['X', [30, 20, 24]], ['Y', [20, 24, 30]], ['Z', [24, 30, 20]]]) {
        for (const axis of ['X', 'Y', 'Z']) {
          await dialog.getByLabel('Rotation ' + axis + ' (°)', { exact: true }).fill(axis === rotated ? '90' : '0');
        }
        await tool('Apply changes').click();
        assert.equal(await status(), 'Changes applied.');
        assert.deepEqual(boundsInSTL(await downloadSTL()), bounds);
      }
      const remembered = (await model()).solids[0].rotation;
      await tool('Top').click();
      await tool('Front').click();
      assert.deepEqual((await model()).solids[0].rotation, remembered);

      await tool('Extrude profile').click();
      const profile = dialog.getByLabel('Profile points (X, Y per line)', { exact: true });
      await profile.fill('-5,-5\n5,5\n-5,5\n5,-5');
      await tool('Create extrusion').click();
      assert.match(await status(), /without crossing/);
      await profile.fill('-5,-5\n-5,5\n5,5\n5,-5');
      await tool('Create extrusion').click();
      assert.match(await dialog.innerText(), /Volume 1[,.]000 units³/);

      await tool('Box').click();
      await tool('Subtract').click();
      assert.match(await dialog.innerText(), /Volume 13[,.]400 units³/);
      const cut = await downloadSTL();
      await tool('Undo').click();
      assert.equal((await model()).solids.length, 2);
      await tool('Redo').click();
      assert.equal((await model()).solids.at(-1).operation, 'subtract');
      await tool('Subtract').click();
      await tool('Remove solid').click();
      await tool('Box').click();
      await tool('Combine').click();
      assert.match(await dialog.innerText(), /Volume 14[,.]400 units³/);

      const importSTL = async (name, buffer) => {
        const picker = modelPage.waitForEvent('filechooser');
        await tool('Import STL').click();
        await (await picker).setFiles({ name, mimeType: 'application/octet-stream', buffer });
      };
      await importSTL('cut.stl', cut);
      await dialog.getByText('cut added.').waitFor();
      assert.match(await dialog.innerText(), /Volume 13[,.]400 units³/);

      const openTriangle = Buffer.from('solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\n' +
        'vertex 6 0 0\nvertex 0 6 0\nendloop\nendfacet\nendsolid triangle\n');
      await importSTL('triangle.stl', openTriangle);
      await dialog.getByText('triangle added.').waitFor();
      assert.match(await dialog.innerText(), /Open mesh/);
      assert.equal(await tool('Subtract').count(), 0);

      await modelPage.locator('#tbBack').dispatchEvent('click');
      await dialog.waitFor({ state: 'hidden' });
      const archive = await readFile(await (await downloadMapArchive(modelPage)).path());
      const entries = await modelPage.evaluate(bytes => {
        const zip = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(zip['map.json']));
        const assets = map.nodes[0].canvasModels[0].model.solids.filter(solid => solid.kind === 'stl');
        return assets.map(({ attachment }) => [attachment.mimeType, [...zip[attachment.content]]]);
      }, [...archive]);
      assert.deepEqual(entries, [['model/stl', [...cut]], ['model/stl', [...openTriangle]]]);

      await modelPage.reload();
      await modelPage.waitForFunction(() => worldStack.length === 1);
      const openPicker = modelPage.waitForEvent('filechooser');
      await modelPage.locator('#tbBack').click();
      await modelPage.getByRole('button', { name: 'Import JMM' }).click();
      await (await openPicker).setFiles({ name: 'Canvas models.jmm', mimeType: 'application/zip', buffer: archive });
      await modelPage.waitForFunction(() => nodes[0]?.canvasModels?.[0]?.model.solids.length === 5);
      await modelPage.evaluate(() => select(nodes[0], { part: 'body' }));
      await open.click();
      await tool('cut').click();
      assert.match(await dialog.innerText(), /Volume 13[,.]400 units³/);
      assert.deepEqual((await model()).solids[0].rotation, remembered);
      assert.deepEqual(remoteRequests, []);
      assert.deepEqual(errors, []);
    } finally {
      await modelPage.close();
    }
  });

  test('JMM archive embeds image bytes and document attachments and reopens from the picker', async () => {
    const preview = await browser.newPage();
    preview.setDefaultTimeout(7000);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGO0WNzOwMAAAAapAWQdNkvYAAAAAElFTkSuQmCC';
    const image = `data:image/png;base64,${png}`;
    const documentBytes = Buffer.from('Meeting notes\n'.repeat(24000));
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      await preview.evaluate(src => {
        loadJsonData({ schemaVersion: 2, name: 'Archive example', nodes: [{
          id: 790, titleHtml: 'Archive details', rolledUp: false, bodyW: 300, bodyH: 200,
          background: { type: 'image', image: src },
          bodyHtml: '<table><tbody><tr><td style="background-color:#43a047">Coffee</td><td>4.50</td></tr></tbody></table>'
            + `<p><span class="note-image-clip" style="width:120px;height:58px"><img src="${src}" width="152" height="76"></span></p>`
        }] });
        select(nodes[0]);
      }, image);
      await preview.locator('#btnAddChild').click({ button: 'right' });
      const filePicker = preview.waitForEvent('filechooser');
      await preview.getByRole('button', { name: 'Attachment child', exact: true }).click();
      await (await filePicker).setFiles({ name: 'Meeting notes.txt', mimeType: 'text/plain', buffer: documentBytes });
      const attachment = preview.locator('.node').filter({ hasText: 'Meeting notes.txt' });
      await attachment.getByRole('button', { name: 'Attachment actions' }).waitFor();
      const download = await downloadMapArchive(preview);
      const bytes = await readFile(await download.path());
      const archive = await preview.evaluate(bytes => {
        const entries = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(entries['map.json']));
        const attachment = map.nodes[1].attachment;
        return { keys: Object.keys(entries), map, image: [...entries[map.nodes[0].background.image]],
          documentLength: entries[attachment.content].length };
      }, [...bytes]);
      assert.equal(archive.map.archiveVersion, 1);
      assert.deepEqual(archive.keys, ['map.json', 'assets/1.png', 'assets/2.txt']);
      assert.equal(archive.map.assets['assets/1.png'], 'image/png');
      assert.equal(archive.map.assets['assets/2.txt'], 'text/plain');
      assert.deepEqual(archive.image, [...Buffer.from(png, 'base64')]);
      assert.equal(archive.documentLength, documentBytes.length);
      assert.match(archive.map.nodes[0].bodyHtml, /src="assets\/1\.png"/);
      assert.doesNotMatch(JSON.stringify(archive.map), /data:image/);

      const nativeExport = await preview.evaluate(() => {
        const metadata = MindMap.prepareNativeJmm();
        const bytes = new Uint8Array(metadata.size);
        for (let offset = 0; offset < metadata.size; offset += 256 * 1024) {
          bytes.set(Uint8Array.from(atob(MindMap.readNativeExportChunk(offset)), ch => ch.charCodeAt(0)), offset);
        }
        MindMap.clearNativeExport();
        const entries = fflate.unzipSync(bytes);
        return { mimeType: metadata.mimeType, length: metadata.size, documentLength: entries['assets/2.txt'].length };
      });
      assert.equal(nativeExport.mimeType, 'application/vnd.mindmap.jmm');
      assert.ok(nativeExport.length > 256 * 1024);
      assert.equal(nativeExport.documentLength, documentBytes.length);

      await preview.reload();
      await preview.waitForFunction(() => worldStack.length === 1);
      const nativeImport = await preview.evaluate(bytes => {
        MindMap.beginNativeJmm();
        const binary = Uint8Array.from(bytes);
        for (let start = 0; start < binary.length; start += 16384) {
          MindMap.appendNativeJmmChunk(btoa(String.fromCharCode(...binary.subarray(start, start + 16384))));
        }
        const metadata = MindMap.stageNativeJmm('Archive example.jmm');
        const result = MindMap.openNativeJmm(null);
        return { metadata, result, attachments: nodes.filter(n => n.attachment).map(n => n.attachment.name) };
      }, [...bytes]);
      assert.equal(nativeImport.metadata.documentId, archive.map.documentId);
      assert.equal(nativeImport.result.opened, true);
      assert.deepEqual(nativeImport.attachments, ['Meeting notes.txt']);

      await preview.reload();
      await preview.waitForFunction(() => worldStack.length === 1);
      const openPicker = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').click();
      await preview.getByRole('button', { name: 'Import JMM' }).click();
      await (await openPicker).setFiles({ name: 'Archive example.jmm', mimeType: 'application/zip', buffer: bytes });
      const note = preview.locator('.node').filter({ hasText: 'Archive details' });
      const restored = note.locator('.note-image-clip img');
      await restored.waitFor();
      assert.equal(await restored.getAttribute('src'), image);
      assert.deepEqual(await restored.evaluate(el => [el.offsetWidth, el.offsetHeight, el.parentElement.offsetWidth, el.parentElement.offsetHeight]), [152, 76, 120, 58]);
      assert.deepEqual(await note.locator('table td').allTextContents(), ['Coffee', '4.50']);
      await attachment.getByRole('button', { name: 'Attachment actions' }).click();
      const savingFile = preview.waitForEvent('download');
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Save attachment', exact: true }).click();
      const savedFile = await savingFile;
      assert.equal(savedFile.suggestedFilename(), 'Meeting notes.txt');
      assert.deepEqual(await readFile(await savedFile.path()), documentBytes);
    } finally {
      await preview.close();
    }
  });

  test('Android working map checkpoint restores nested selection, active edits, ink, and attachments', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    const documentId = '78b439c0-a810-4a3c-95f0-c501d5929490';
    const attachment = Buffer.from('Meeting notes\n'.repeat(24000)).toString('base64');
    async function restartFromCheckpoint() {
      const chunks = await preview.evaluate(() => {
        const exportChunk = MindMap.readNativeExportChunk(0);
        const size = MindMap.prepareNativeRecovery();
        if (MindMap.readNativeExportChunk(0) !== exportChunk) throw new Error('Checkpoint overwrote a pending file export');
        const chunks = [];
        for (let offset = 0; offset < size; offset += 256 * 1024) chunks.push(MindMap.readNativeRecoveryChunk(offset));
        MindMap.finishNativeRecovery(true);
        if (MindMap.prepareNativeRecovery() !== 0) throw new Error('An unchanged checkpoint was staged again');
        return chunks;
      });
      assert.ok(chunks.length >= 2);
      await preview.reload();
      assert.equal(await preview.evaluate(chunks => {
        MindMap.beginNativeJmm();
        for (const chunk of chunks) MindMap.appendNativeJmmChunk(chunk);
        return MindMap.restoreNativeRecovery();
      }, chunks), true);
    }
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(({ documentId, attachment }) => {
        loadJsonData({ schemaVersion: 2, documentId, name: 'Working map', nodes: [
          { id: 7300, titleHtml: 'Canvas', bodyType: 'canvas', rolledUp: false },
          { id: 7301, titleHtml: 'Nested note', parentId: 7300, inBody: true, isNestedMapRoot: true, rolledUp: false,
            bodyHtml: '<p><strong>Original</strong> <span class="formula-value" data-formula="=SUM(1,3)">4</span></p>' },
          { id: 7302, titleHtml: 'Meeting notes.txt', parentId: 7300,
            attachment: { name: 'Meeting notes.txt', mimeType: 'text/plain', content: attachment } }
        ] });
        MindMap.prepareNativeJmm();
        const [, note] = nodes;
        setMaximized(true, nodes[0]);
        setMaximized(true, note);
        openTiptapEditor(note, 'body');
      }, { documentId, attachment });
      await preview.locator('.node.editing .ProseMirror').click();
      await preview.keyboard.press('End');
      await preview.keyboard.insertText(' Unsaved draft');
      await preview.evaluate(() => {
        const text = tiptapEditor.view.dom.querySelector('strong').firstChild;
        getSelection().setBaseAndExtent(text, 1, text, 4);
      });
      await restartFromCheckpoint();
      await preview.waitForFunction(() => getSelection().toString() === 'rig');
      assert.deepEqual(await preview.evaluate(expectedAttachment => ({
        documentId: activeJmmId, title: currentMapName, selected: selected.id,
        frames: [editorSaved.previous.node.id, editorSaved.node.id],
        text: tiptapEditor.view.dom.textContent.trim(), style: tiptapEditor.getHTML().includes('<strong>Original</strong>'),
        formula: tiptapEditor.view.dom.querySelector('[data-formula]')?.dataset.formula,
        attachmentIntact: nodes.find(n => n.id === 7302).attachment.content === expectedAttachment
      }), attachment), { documentId, title: 'Working map', selected: 7301, frames: [7300, 7301],
        text: 'Original 4 Unsaved draft', style: true, formula: '=SUM(1,3)', attachmentIntact: true });

      await preview.evaluate(() => {
        closeTiptapEditor({ reflow: false });
        const canvasNode = editorSaved.node;
        if (canvasNode.rolledUp) canvasNode.setRolled(false, { animate: false });
        startCanvasAnnotation(canvasNode);
      });
      const ink = preview.locator('#inkOverlay');
      await ink.waitFor();
      const surface = await ink.boundingBox();
      await preview.mouse.move(surface.x + 32, surface.y + 40);
      await preview.mouse.down();
      await preview.mouse.move(surface.x + 90, surface.y + 80, { steps: 8 });
      await preview.mouse.up();
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 1);
      await restartFromCheckpoint();
      assert.deepEqual(await preview.evaluate(() => [bodyAnnotationNode.id, inkOverlay.strokes.length]), [7300, 1]);
      const finalMap = await preview.evaluate(() => {
        const { size } = MindMap.prepareNativeJmm();
        const bytes = new Uint8Array(size);
        for (let offset = 0; offset < size; offset += 256 * 1024) {
          bytes.set(Uint8Array.from(atob(MindMap.readNativeExportChunk(offset)), ch => ch.charCodeAt(0)), offset);
        }
        return JSON.parse(fflate.strFromU8(fflate.unzipSync(bytes)['map.json']));
      });
      assert.equal(finalMap.recovery, undefined);
      assert.match(finalMap.nodes.find(n => n.id === 7300).bodyHtml, /body-ink/);
      assert.match(finalMap.nodes.find(n => n.id === 7301).bodyHtml, /Unsaved draft/);
    } finally {
      await preview.close();
    }
  });

  test('long-press Paste replaces the editor selection with clipboard text', async () => {
    for (const native of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: 720, height: 760 }, isMobile: true, hasTouch: true,
        permissions: ['clipboard-read', 'clipboard-write']
      });
      try {
        if (native) {
          await preview.route(MAP_URL, async route => {
            const response = await route.fetch();
            const body = (await response.text())
              .replace("location.href = 'mindnote:paste-text';",
                "queueMicrotask(() => MindMap.finishNativeClipboardRead('clipboard <text>'));");
            await route.fulfill({ response, body });
          });
        }
        await preview.goto(MAP_URL);
        await preview.evaluate(async native => {
          if (native) MindMap.enableNativeMapLibrary(null, null, true);
          else await navigator.clipboard.writeText('clipboard <text>');
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 8530, titleHtml: 'Paste here', bodyHtml: '<p>Before word after</p>',
              bodyW: 340, bodyH: 200, rolledUp: false }
          ] });
          selectAndPan(nodes[0]);
          openTiptapEditor(nodes[0], 'body');
        }, native);
        const editor = preview.locator('.ProseMirror[contenteditable="true"]');
        const point = await editor.locator('p').first().evaluate(paragraph => {
          const range = document.createRange();
          range.setStart(paragraph.firstChild, 7);
          range.setEnd(paragraph.firstChild, 11);
          tiptapEditor.focusSelection(range);
          const rect = range.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        });
        const touch = await preview.context().newCDPSession(preview);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        const paste = preview.locator('.type-menu').getByRole('button', { name: 'Paste', exact: true });
        await paste.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await paste.tap();
        await editor.getByText('Before clipboard <text> after', { exact: true }).waitFor();
        await preview.getByRole('button', { name: 'Done', exact: true }).tap();
        assert.match(await preview.evaluate(() => nodes[0].bodyHtml), /Before clipboard &lt;text&gt; after/);
      } finally {
        await preview.close();
      }
    }
  });

  test('long-press Copy and Cut use the selected editor text, with Paste and Select all', async () => {
    const preview = await browser.newPage({
      viewport: { width: 720, height: 760 }, isMobile: true, hasTouch: true,
      permissions: ['clipboard-read', 'clipboard-write']
    });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 8530, titleHtml: 'Clipboard', bodyHtml: '<p>Before <strong>selected words</strong> after</p>',
            bodyW: 340, bodyH: 200, rolledUp: false }
        ] });
        selectAndPan(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const editor = preview.locator('.ProseMirror[contenteditable="true"]');
      const menu = preview.locator('.type-menu');
      const touch = await preview.context().newCDPSession(preview);
      const hold = async (point, action) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        const item = menu.getByRole('button', { name: action, exact: true });
        await item.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await item.tap();
      };
      const firstWord = await editor.locator('strong').evaluate(element => {
        const range = document.createRange();
        range.setStart(element.firstChild, 0);
        range.setEnd(element.firstChild, 8);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await hold(firstWord, 'Copy');
      assert.equal(await preview.evaluate(() => navigator.clipboard.readText()), 'selected');
      assert.equal(await editor.locator('strong').textContent(), 'selected words');
      const selection = await editor.locator('strong').evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        tiptapEditor.focusSelection(range);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await hold(selection, 'Cut');
      assert.equal(await preview.evaluate(() => navigator.clipboard.readText()), 'selected words');
      assert.equal(await editor.locator('p').first().textContent(), 'Before  after');
      const body = await editor.boundingBox();
      await hold({ x: body.x + 35, y: body.y + 65 }, 'Paste');
      await editor.getByText('selected words', { exact: true }).waitFor();
      const expected = (await editor.innerText()).trim();
      await hold(firstWord, 'Select all');
      assert.equal(await preview.evaluate(() => getSelection().toString().trim()), expected);
      await menu.getByRole('button', { name: 'Copy', exact: true }).tap();
      assert.equal((await preview.evaluate(() => navigator.clipboard.readText())).trim(), expected);
    } finally {
      await preview.close();
    }
  });

  test('map and body creation menus offer floating node types on right-click and long press', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Free placement', nodes: [
          { id: 7170, titleHtml: 'Owner', bodyHtml: '<p>Original text</p>', rolledUp: false, bodyW: 310, bodyH: 245 }
        ] });
        select(nodes[0]);
      });
      assert.equal(await preview.getByRole('button', { name: 'Add floating map' }).count(), 0);
      const menu = preview.locator('.type-menu');
      await preview.mouse.dblclick(640, 310);
      assert.equal(await preview.evaluate(() => nodes.length), 1);
      await preview.mouse.click(640, 310, { button: 'right' });
      assert.ok(await menu.getByRole('button').count() <= 7);
      await menu.getByRole('button', { name: 'More', exact: true }).click();
      await menu.getByRole('button', { name: 'Back', exact: true }).click();
      await menu.getByRole('button', { name: '3D Model', exact: true }).waitFor();
      await menu.getByRole('button', { name: 'More', exact: true }).click();
      await menu.getByRole('button', { name: /Query/ }).click();
      assert.deepEqual(await preview.evaluate(() => [selected.bodyType, selected.isFloatingRoot, selected.parent]), ['query', true, null]);
      const touch = await preview.context().newCDPSession(preview);
      const beforeHold = await preview.evaluate(() => [canvas.scrollLeft, canvas.scrollTop]);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 650, y: 460 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 656, y: 468 }] });
      await menu.waitFor();
      assert.deepEqual(await preview.evaluate(() => [canvas.scrollLeft, canvas.scrollTop]), beforeHold);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await menu.getByRole('button', { name: /Document/ }).tap();
      assert.deepEqual(await preview.evaluate(() => [selected.bodyType, selected.isFloatingRoot, selected.parent]), ['document', true, null]);

      await preview.mouse.click(580, 120, { button: 'right' });
      await menu.getByRole('button', { name: 'Image', exact: true }).click();
      const imagePicker = preview.waitForEvent('filechooser');
      await preview.getByRole('button', { name: 'Choose image', exact: true }).click();
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGO0WNzOwMAAAAapAWQdNkvYAAAAAElFTkSuQmCC';
      await (await imagePicker).setFiles({ name: 'Canvas image.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
      const image = preview.locator('.node .note-attachment-image img[alt="Canvas image.png"]');
      await image.waitFor();
      assert.deepEqual(await preview.evaluate(() => [selected.isFloatingRoot, selected.attachment.mimeType]), [true, 'image/png']);

      await preview.evaluate(() => { select(nodes[0]); panToNodeInstant(nodes[0]); openTiptapEditor(nodes[0], 'body'); });
      const box = await preview.locator('.node.editing .body-content').boundingBox();
      await preview.mouse.click(box.x + 40, box.y + 110, { button: 'right' });
      assert.equal(await menu.getByRole('button', { name: 'Center map', exact: true }).count(), 0);
      await menu.getByRole('button', { name: /Canvas/ }).click();
      assert.deepEqual(await preview.evaluate(() => [selected.bodyType, selected._inBody, selected.parent.id]), ['canvas', true, 7170]);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 145, y: box.y + 170 }] });
      await menu.waitFor();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await menu.getByRole('button', { name: /Document/ }).tap();
      const view = () => preview.evaluate(() => nodes.map(n => [n.id, n.parent?.id, n.bodyType, !!n._inBody, n.x, n.y]).sort((a, b) => a[0] - b[0]));
      const before = await view();
      assert.equal(before.filter(node => node[1] === 7170 && node[3]).length, 2);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await view(), before);
      assert.match(await preview.locator('.node').filter({ hasText: 'Owner' }).locator(':scope > .body > .body-content').textContent(), /Original text/);
      assert.equal(await image.getAttribute('src'), `data:image/png;base64,${png}`);
    } finally {
      await preview.close();
    }
  });

  test('Image node Take photo reports unavailable camera without opening the file picker', async () => {
    const preview = await browser.newPage();
    preview.setDefaultTimeout(5000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      let pickerOpened = false;
      preview.on('filechooser', () => { pickerOpened = true; });
      await preview.evaluate(() => {
        Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
        MindMap.pickAttachment(nodes[0], 'image/*');
      });
      const dialog = preview.getByRole('dialog', { name: 'Add an image' });
      await dialog.getByRole('button', { name: 'Take photo', exact: true }).click();
      assert.equal(pickerOpened, false);
      assert.match(await dialog.getByRole('status').textContent(), /camera capture is unavailable/i);
      const fileChooser = preview.waitForEvent('filechooser');
      await dialog.getByRole('button', { name: 'Choose image', exact: true }).click();
      assert.equal(await (await fileChooser).element().getAttribute('accept'), 'image/*');
    } finally {
      await preview.close();
    }
  });

  test('Image node Take photo uses the Android camera bridge when the host advertises it', async () => {
    const preview = await browser.newPage();
    preview.setDefaultTimeout(5000);
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'false')
          .replace('location.href = `mindnote:${command}`;', 'window.nativeImageCommand = command;');
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      let pickerOpened = false;
      preview.on('filechooser', () => { pickerOpened = true; });
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7102, titleHtml: 'Images' }] });
        MindMap.enableNativeImageCapture();
        MindMap.pickAttachment(nodes[0], 'image/*');
      });
      await preview.getByRole('button', { name: 'Take photo', exact: true }).click();
      assert.equal(pickerOpened, false);
      const result = await preview.evaluate(() => {
        const jpeg = document.createElement('canvas').toDataURL('image/jpeg').split(',')[1];
        MindMap.appendNativeAttachmentChunk(jpeg);
        const { attached } = MindMap.finishNativeAttachment('Photo.jpg', 'image/jpeg');
        MindMap.clearNativeAttachment();
        return [window.nativeImageCommand, attached, nodes[0].children[0]?.attachment?.mimeType];
      });
      assert.deepEqual(result, ['capture-image-photo', true, 'image/jpeg']);
    } finally {
      await preview.close();
    }
  });

  test('Image node source actions capture a photo and screenshot into normal image attachments', async () => {
    const preview = await browser.newPage();
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7101, titleHtml: 'Images' }] });
        window.imageCaptureStreams = [];
        function sampleVideo() {
          const source = document.createElement('canvas');
          source.width = 56;
          source.height = 32;
          const context = source.getContext('2d');
          context.fillStyle = '#0a875a';
          context.fillRect(0, 0, source.width, source.height);
          const stream = source.captureStream(5);
          window.imageCaptureStreams.push(stream);
          return stream;
        }
        Object.defineProperty(navigator, 'mediaDevices', { value: {
          getDisplayMedia: async () => sampleVideo(),
          getUserMedia: async () => sampleVideo()
        } });
      });
      const openMenu = () => preview.evaluate(() => MindMap.pickAttachment(nodes[0], 'image/*'));
      let dialog = preview.getByRole('dialog', { name: 'Add an image' });
      await openMenu();
      assert.deepEqual(await dialog.getByRole('button').allTextContents(), ['Take photo', 'Take screenshot', 'Choose image', 'Cancel']);
      await dialog.getByRole('button', { name: 'Take screenshot', exact: true }).click();
      await preview.waitForFunction(() => nodes[0].children.some(node => node.attachment?.name === 'Screenshot.png'));
      await openMenu();
      await dialog.getByRole('button', { name: 'Take photo', exact: true }).click();
      dialog = preview.getByRole('dialog', { name: 'Take photo' });
      await dialog.getByRole('button', { name: 'Take photo', exact: true }).click();
      await preview.waitForFunction(() => nodes[0].children.some(node => node.attachment?.name === 'Photo.jpg'));
      await preview.waitForFunction(() => window.imageCaptureStreams.every(stream => stream.getTracks().every(track => track.readyState === 'ended')));
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      const attachments = await preview.evaluate(() => nodes[0].children.map(node => [node.attachment.name, node.attachment.mimeType]));
      assert.deepEqual(attachments.sort(), [['Photo.jpg', 'image/jpeg'], ['Screenshot.png', 'image/png']]);
      const images = preview.locator('.note-attachment-image img');
      await preview.waitForFunction(() => [...document.querySelectorAll('.note-attachment-image img')].every(img => img.naturalWidth === 56));
      assert.equal(await images.count(), 2);
    } finally {
      await preview.close();
    }
  });

  test('reparenting a branch keeps the destination folded through undo, redo, and JMM reopen', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 720 }, reducedMotion: 'reduce' });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Folded destination', nodes: [
          { id: 7580, titleHtml: 'Root', x: 440, y: 360 },
          { id: 7581, parentId: 7580, titleHtml: 'Destination', x: 180, y: 285, side: 'left', folded: true },
          { id: 7582, parentId: 7581, titleHtml: 'Existing child', x: 65, y: 350, side: 'left' },
          { id: 7583, parentId: 7580, titleHtml: 'Moved branch', x: 775, y: 385, side: 'right' },
          { id: 7584, parentId: 7583, titleHtml: 'Moved child', x: 980, y: 438, side: 'right' }
        ] });
        restoreJmmViewport({ zoom: .8, originX: 0, originY: 0, centerX: 550, centerY: 370 });
      });
      const title = name => preview.locator('.titlebar > .title').getByText(name, { exact: true });
      const target = await title('Destination').boundingBox();
      await title('Moved branch').hover();
      await preview.mouse.down();
      await preview.waitForFunction(() => drag?.reparentMode);
      await preview.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
      await preview.mouse.up();
      await preview.locator('#dropActionMenu').getByRole('button', { name: 'Move', exact: true }).click();
      const state = () => preview.evaluate(() => {
        const destination = nodes.find(node => node.id === 7581);
        const branch = nodes.find(node => node.id === 7583);
        return [destination.folded, branch.parent.id, branch.el.isConnected, branch.children[0].el.isConnected];
      });
      assert.deepEqual(await state(), [true, 7581, false, false]);
      assert.equal(await preview.evaluate(() => selected.id), 7581);
      await preview.evaluate(() => doUndo());
      assert.deepEqual(await state(), [true, 7580, true, true]);
      await preview.evaluate(() => doRedo());
      assert.deepEqual(await state(), [true, 7581, false, false]);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await state(), [true, 7581, false, false]);
      await preview.evaluate(() => nodes.find(node => node.id === 7581).el.querySelector(':scope > .fold').click());
      assert.deepEqual(await state(), [false, 7581, true, true]);
    } finally {
      await preview.close();
    }
  });

  test('reparent drops offer Move, Copy, Link and Shadow and keep both placement types in JMM', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 720 }, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Drop actions', nodes: [
          { id: 7590, titleHtml: 'Root', x: 430, y: 360 },
          { id: 7591, titleHtml: 'Branch', parentId: 7590, x: 770, y: 380, side: 'right' },
          { id: 7592, titleHtml: 'Child', parentId: 7591, x: 980, y: 438, side: 'right',
            bodyHtml: '<p><strong>Rich content</strong></p>' },
          { id: 7593, titleHtml: 'Target', parentId: 7590, x: 180, y: 280, side: 'left', rolledUp: false,
            bodyW: 240, bodyH: 230, bodyHtml: '<p>Drop below this line.</p>' },
          { id: 7594, titleHtml: 'Original view', parentId: 7590, x: 180, y: 590, side: 'left', shadowSourceId: 7591 }
        ] });
        restoreJmmViewport({ zoom: .8, originX: 0, originY: 0, centerX: 610, centerY: 444 });
      });
      const title = name => preview.locator('.node .titlebar > .title').filter({ hasText: new RegExp('^' + name + '$') }).first();
      const menu = preview.locator('#dropActionMenu');
      const holdAndDrop = async (from, x, y) => {
        await title(from).hover();
        const rect = await title(from).boundingBox();
        await preview.mouse.down();
        await preview.waitForFunction(() => drag?.reparentMode).catch(async error => {
          const state = await preview.evaluate(() => ({gesture, drag: drag?.n?.text, nodes: nodes.map(n => [n.id,n.text,n.x,n.y])}));
          throw new Error('Hold ' + from + ' at ' + JSON.stringify(rect) + ' ' + JSON.stringify(state) + ' ' + error.message);
        });
        await preview.mouse.move(x, y, { steps: 12 });
        const destination = await preview.evaluate(({x,y}) => {
          const drop = dropDestination({ clientX: x, clientY: y }, drag.n);
          return { drop: drop && [drop.type, drop.parent.id], hits: document.elementsFromPoint(x, y).slice(0,8).map(e => [e.id, e.getAttribute('class')]) };
        }, {x,y});
        await preview.mouse.up();
        assert.equal(await menu.count(), 1, JSON.stringify({ from, x, y, destination }));
      };
      const targetBox = await title('Target').boundingBox();
      const x = targetBox.x + targetBox.width / 2;
      const y = targetBox.y + targetBox.height / 2;
      const before = await preview.evaluate(() => nodes.map(n => [n.id, n.parent?.id, n.x, n.y]));
      await holdAndDrop('Branch', x, y);
      assert.deepEqual(await menu.getByRole('button').allTextContents(), ['Move', 'Copy', 'Link', 'Shadow']);
      assert.deepEqual(await preview.evaluate(() => nodes.map(n => [n.id, n.parent?.id, n.x, n.y])), before);
      await preview.keyboard.press('Escape');
      assert.equal(await menu.count(), 0);

      await holdAndDrop('Branch', x, y);
      await menu.getByRole('button', { name: 'Copy' }).click();
      assert.equal(await preview.evaluate(() => {
        const branch = nodes.find(n => n.id === 7593).children.find(n => n.text === 'Branch');
        return branch?.children[0]?.bodyHtml;
      }), '<p><strong>Rich content</strong></p>');

      const target = () => preview.evaluate(async () => {
        await Promise.all(document.getElementById('content').getAnimations({subtree:true}).map(animation => animation.finished.catch(() => {})));
        const rect = nodes.find(n => n.id === 7593).el.querySelector(':scope > .body').getBoundingClientRect();
        return { x: rect.left + 55, y: rect.top + 120 };
      });
      let body = await target();
      await holdAndDrop('Branch', body.x, body.y);
      await menu.getByRole('button', { name: 'Link' }).click();
      assert.equal(await preview.evaluate(() => nodes.filter(n => n._inBody && n.nodeLinkId === 7591).length), 1);

      body = await target();
      await holdAndDrop('Branch', body.x, body.y);
      await menu.getByRole('button', { name: 'Shadow', exact: true }).click();
      assert.equal(await preview.evaluate(() => nodes.filter(n => n._inBody && n._source?.id === 7591).length), 1);

      body = await target();
      await holdAndDrop('Original view', body.x, body.y);
      assert.deepEqual(await menu.getByRole('button').allTextContents(), ['Move', 'Copy', 'Link']);
      await menu.getByRole('button', { name: 'Move' }).click();
      const stableStructure = () => preview.evaluate(() => nodes
        .map(n => [n.id, n.parent?.id ?? null, !!n._inBody, n._source?.id ?? null, n.nodeLinkId ?? null])
        .sort((a, b) => a[0] - b[0]));
      const structure = await stableStructure();
      assert.ok(structure.some(([id, parent, inBody]) => id === 7594 && parent === 7593 && inBody));
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await stableStructure(), structure);
    } finally {
      await preview.close();
    }
  });

  test('shadowing Progress Description into Timeline Description preserves the outer layout', async () => {
    const preview = await browser.newPage({ viewport: { width: 430, height: 860 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.waitForTimeout(550); // The demo centers itself during startup.
      const ids = await preview.evaluate(() => {
        const description = title => nodes.find(n => n.text === title).children.find(n => n.text === 'Description');
        const target = description('Timeline');
        const source = description('Progress');
        select(target);
        target.setRolled(false, { animate: false });
        layoutHierarchical(nodes[0]);
        restoreJmmViewport({ zoom: 0.67, originX: 0, originY: 0, centerX: target.x + 100, centerY: (target.y + source.y) / 2 });
        return { target: target.id, source: source.id };
      });
      const outerLayout = () => preview.evaluate(() => ({
        positions: nodes.filter(n => !n._inBody && n.el.isConnected).map(n => [n.id, n.x, n.y]).sort((a, b) => a[0] - b[0]),
        bounds: { ...content._bounds },
        viewport: readJmmViewport()
      }));
      const points = await preview.evaluate(async ids => {
        const source = nodes.find(n => n.id === ids.source);
        const target = nodes.find(n => n.id === ids.target);
        await Promise.allSettled([...source.el.getAnimations(), ...target.el.getAnimations({ subtree: true })].map(animation => animation.finished));
        const title = source.el.querySelector(':scope > .titlebar > .title').getBoundingClientRect();
        const body = target.el.querySelector(':scope > .body').getBoundingClientRect();
        return {
          start: { x: title.left + title.width / 2, y: title.top + title.height / 2 },
          end: { x: body.left + body.width * 0.66, y: body.top + body.height / 2 }
        };
      }, ids);
      const before = await outerLayout();
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [points.start] });
      await preview.waitForFunction(() => drag?.reparentMode);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [points.end] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.locator('#dropActionMenu').getByRole('button', { name: 'Shadow', exact: true }).tap();
      assert.deepEqual(await outerLayout(), before);

      const inspectShadow = () => preview.evaluate(ids => {
        const target = nodes.find(n => n.id === ids.target);
        const body = target.el.querySelector(':scope > .body.open');
        const shadow = target.children.find(n => n._source?.id === ids.source);
        const layer = body?.querySelector(':scope > .body-canvas');
        return {
          id: shadow?.id,
          mounted: !!layer && shadow?.el.parentElement === layer,
          fits: !!body && !!shadow && shadow.x >= 0 && shadow.x + nodeW(shadow) <= body.clientWidth,
          text: shadow?.bodyHtml
        };
      }, ids);
      const shadow = await inspectShadow();
      assert.ok(shadow.mounted && shadow.fits);
      assert.match(shadow.text, /Progress bar/);

      await preview.evaluate(() => layoutHierarchical(nodes[0]));
      assert.deepEqual(await outerLayout(), before);
      await preview.evaluate(() => {
        const note = nodes.find(n => n.text === 'References');
        shiftNode(note, 30, 0);
        setNodePos(note);
      });
      const customized = (await outerLayout()).positions;
      await preview.evaluate(async () => {
        doUndo();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      assert.equal((await inspectShadow()).id, undefined);
      assert.deepEqual((await outerLayout()).positions, customized);
      await preview.evaluate(() => doRedo());
      assert.deepEqual(await inspectShadow(), shadow);
      assert.deepEqual((await outerLayout()).positions, customized);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await inspectShadow(), shadow);
      assert.deepEqual((await outerLayout()).positions, customized);
    } finally {
      await preview.close();
    }
  });

  async function openBodyShadowFixture(preview) {
    await preview.goto(MAP_URL);
    await preview.waitForFunction(() => initComplete);
    await preview.evaluate(() => {
      loadJsonData({ schemaVersion: 2, name: 'Embedded shadow', nodes: [
        { id: 7700, titleHtml: 'Root' },
        { id: 7701, parentId: 7700, titleHtml: 'Host note', side: 'right', bodyHtml: '<p>Host text.</p>',
          bodyW: 215, bodyH: 170, rolledUp: false },
        { id: 7702, parentId: 7700, titleHtml: 'Other branch', side: 'right' },
        { id: 7703, parentId: 7700, titleHtml: 'Source', side: 'left' },
        { id: 7704, parentId: 7701, titleHtml: 'Shadow', shadowSourceId: 7703, inBody: true, isNestedMapRoot: true,
          side: 'right', x: 26, y: 74 }
      ] });
      select(nodes.find(n => n.id === 7701));
      panToNodeInstant(selected);
    });
  }

  test('resizing a note with a body shadow reflows the outer branch', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    try {
      await openBodyShadowFixture(preview);
      const geometry = () => preview.evaluate(() => {
        const owner = nodes.find(n => n.id === 7701);
        const shadow = nodes.find(n => n.id === 7704);
        const sibling = nodes.find(n => n.id === 7702);
        return { height: owner.bodyH, bottom: owner.y + nodeH(owner), siblingY: sibling.y, inner: [shadow.x, shadow.y] };
      });
      const before = await geometry();
      await preview.evaluate(() => select(selected, { part: 'body' }));
      const grip = await preview.locator('.node.selected > .body > .resize').boundingBox();
      const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x + 20, y + 70, { steps: 8 });
      await preview.mouse.up();
      const resized = await geometry();
      assert.equal(resized.height, before.height + 70);
      assert.ok(resized.siblingY >= resized.bottom && resized.siblingY > before.siblingY);
      assert.deepEqual(resized.inner, before.inner);
    } finally {
      await preview.close();
    }
  });

  test('adding a child through a body shadow reveals it in the same body and at the source', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    try {
      await openBodyShadowFixture(preview);
      await preview.locator('.body-canvas .title').getByText('Shadow', { exact: true }).click();
      await preview.locator('#btnAddChild').click();
      const created = await preview.evaluate(() => ({
        shadowId: selected.id,
        sourceId: selected._source?.id,
        shadowParent: selected.parent.id,
        sourceParent: selected._source?.parent.id
      }));
      assert.equal(created.shadowParent, 7704);
      assert.equal(created.sourceParent, 7703);

      const expectReachable = () => preview.waitForFunction(id => {
        const child = nodes.find(node => node.id === id);
        const viewport = nodes.find(node => node.id === 7701).el.querySelector(':scope > .body > .body-content');
        const layer = viewport.parentElement.querySelector(':scope > .body-canvas');
        if (child?.el.parentElement !== layer) return false;
        const title = child.el.querySelector(':scope > .titlebar').getBoundingClientRect();
        const area = viewport.getBoundingClientRect();
        const hit = document.elementFromPoint(title.left + title.width / 2, title.top + title.height / 2);
        return selected === child && viewport.scrollLeft > 0 && title.left >= area.left - 1
          && title.right <= area.left + viewport.clientWidth + 1 && hit?.closest('.node') === child.el;
      }, created.shadowId);
      await expectReachable();
      await preview.keyboard.press('ArrowLeft');
      await preview.waitForFunction(() => selected?.id === 7704);
      const fold = preview.locator('.body-canvas .node.selected > .fold');
      await fold.click();
      assert.equal(await preview.evaluate(id => nodes.find(n => n.id === id).el.isConnected, created.shadowId), false);
      await fold.click();
      await preview.keyboard.press('ArrowRight');
      await expectReachable();

      await preview.keyboard.press('Control+z');
      assert.equal(await preview.evaluate(id => nodes.some(node => node.id === id || node._sourceId === id), created.sourceId), false);
      await preview.keyboard.press('Control+Shift+z');
      await expectReachable();

      await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        const parent = nodes.find(n => n.id === 7704);
        selectAndPan(parent);
      });
      await preview.keyboard.press('ArrowRight');
      await expectReachable();
      assert.equal(await preview.evaluate(id => nodes.find(n => n.id === id).parent.id, created.sourceId), 7703);

      await preview.evaluate(id => {
        const olderMap = JSON.parse(MindMap.prepareJmmSave().content);
        delete olderMap.documentId;
        Object.assign(olderMap.nodes.find(node => node.id === id), { inBody: false, x: -200, y: 1200 });
        olderMap.nodes.find(node => node.id === 7701).rolledUp = false;
        loadJsonData(olderMap);
        selectAndPan(nodes.find(node => node.id === 7704));
      }, created.shadowId);
      await preview.keyboard.press('ArrowRight');
      await expectReachable();
    } finally {
      await preview.close();
    }
  });

  test('a held drag over the current body repositions the nested node without drop actions', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    try {
      await openBodyShadowFixture(preview);
      const position = () => preview.evaluate(() => {
        const node = nodes.find(item => item.id === 7704);
        return [node.x, node.y, node.parent.id];
      });
      const before = await position();
      const title = preview.locator('.body-canvas .title').getByText('Shadow', { exact: true });
      await title.hover();
      const box = await title.boundingBox();
      await preview.mouse.down();
      await preview.waitForFunction(() => drag?.reparentMode);
      await preview.mouse.move(box.x + box.width / 2 + 24, box.y + box.height / 2 + 34, { steps: 6 });
      assert.equal(await preview.locator('.drop-highlight').count(), 0);
      await preview.mouse.up();
      assert.equal(await preview.locator('#dropActionMenu').count(), 0);
      assert.deepEqual(await position(), [before[0] + 24, before[1] + 34, before[2]]);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await position(), [before[0] + 24, before[1] + 34, before[2]]);
    } finally {
      await preview.close();
    }
  });

  test('document text flows around an embedded PDF moved by its titleless body frame', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 850 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'Flow around reference', nodes: [
          { id: 7780, titleHtml: 'Document', bodyType: 'document', bodyW: 410, bodyH: 540,
            bodyHtml: '<p>Start of the document. </p>', rolledUp: false },
          { id: 7781, parentId: 7780, titleHtml: 'PDF', titleHidden: true, bodyType: 'attachment',
            x: 45, y: 87, bodyW: 255, bodyH: 150, inBody: true, isNestedMapRoot: true, rolledUp: false,
            attachment: { name: 'Reference.pdf', mimeType: 'application/pdf', content } }
        ] });
        selectAndPan(nodes[0]);
      }, pdfFixture([[400, 550]]).toString('base64'));
      await preview.getByRole('button', { name: 'View PDF', exact: true }).click();
      await preview.locator('.pdf-page').getByRole('img').waitFor();
      await preview.evaluate(() => {
        select(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const editable = preview.locator('#content > .node > .body > .body-content > .ProseMirror[contenteditable="true"]');
      await editable.waitFor();
      const readFlow = () => preview.evaluate(() => {
        const pdf = nodes[1];
        const bounds = pdf.el.getBoundingClientRect();
        const note = nodes[0].el.querySelector(':scope > .body > .body-content');
        const range = document.createRange();
        range.selectNodeContents(note.querySelector('.ProseMirror p'));
        const lines = [...new Map([...range.getClientRects()].filter(rect => rect.width > 0)
          .map(rect => [rect.top, rect])).values()];
        return {
          y: pdf.y,
          height: pdf.bodyH,
          above: lines.filter(rect => rect.bottom <= bounds.top).length,
          below: lines.filter(rect => rect.top >= bounds.bottom).length,
          overlaps: lines.some(rect => rect.bottom > bounds.top && rect.top < bounds.bottom)
        };
      });
      const original = await readFlow();
      await editable.locator('p').first().evaluate(paragraph => {
        const caret = document.createRange();
        caret.selectNodeContents(paragraph);
        caret.collapse(false);
        tiptapEditor.focusSelection(caret);
      });
      await preview.keyboard.insertText(' ' + 'Text keeps flowing in the document. '.repeat(24).trimEnd());
      assert.equal(await editable.locator('p').filter({ hasText: /\S/ }).count(), 1);
      const typed = await readFlow();
      assert.equal(typed.y, original.y);
      assert.ok(typed.above > 0 && typed.below > 0 && !typed.overlaps, JSON.stringify(typed));
      await preview.locator('#tbDone').click();
      const committed = await readFlow();
      assert.equal(committed.y, typed.y);
      assert.ok(committed.above > 0 && committed.below > 0 && !committed.overlaps, JSON.stringify(committed));

      const body = preview.locator('#content > .node > .body > .body-canvas > .node.title-hidden > .body.open');
      const frame = await body.boundingBox();
      const x = frame.x + 5, y = frame.y + 38;
      assert.equal(await body.evaluate((element, point) => document.elementFromPoint(point.x, point.y)
        === element.querySelector(':scope > .body-frame-grip'), { x, y }), true);
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 25 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 64 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const moved = await readFlow();
      assert.equal(moved.y, committed.y + 64);
      assert.equal(moved.height, committed.height);
      assert.ok(moved.above > committed.above && moved.below < committed.below && !moved.overlaps, JSON.stringify(moved));

      await preview.evaluate(() => select(nodes[1], { part: 'body' }));
      const grip = await body.locator(':scope > .resize').boundingBox();
      await preview.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 + 24, { steps: 5 });
      await preview.mouse.up();
      const resized = await readFlow();
      assert.equal(resized.y, moved.y);
      assert.equal(resized.height, moved.height + 24);
      assert.equal(resized.overlaps, false);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await preview.evaluate(() => nodes.find(node => node.id === 7781).y), moved.y);
    } finally {
      await preview.close();
    }
  });

  test('editing a containing note keeps its embedded PDF visible at the same reading position', async () => {
    const preview = await browser.newPage({ viewport: { width: 1040, height: 800 } });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'Embedded reading position', nodes: [
          { id: 7790, titleHtml: 'Notes', bodyType: 'document', bodyW: 400, bodyH: 400,
            bodyHtml: '<p>Notes above the PDF</p>', rolledUp: false },
          { id: 7791, parentId: 7790, titleHtml: 'Reference', x: 50, y: 76, bodyW: 285, bodyH: 210,
            inBody: true, isNestedMapRoot: true, rolledUp: false,
            attachment: { name: 'Reference.pdf', mimeType: 'application/pdf', content } }
        ] });
        selectAndPan(nodes[0]);
      }, pdfFixture(Array.from({ length: 4 }, () => [480, 720])).toString('base64'));
      await preview.getByRole('button', { name: 'View PDF', exact: true }).click();
      const pdf = preview.locator('.body-canvas > .node > .body > .pdf-scroll');
      await pdf.getByRole('img', { name: 'Page 1 of 4 in Reference.pdf' }).waitFor();
      const next = pdf.getByRole('button', { name: 'Next PDF page' });
      await next.click();
      await next.click();
      const pageThree = pdf.getByRole('img', { name: 'Page 3 of 4 in Reference.pdf' });
      await pageThree.waitFor();
      await pdf.evaluate(host => { host.scrollTop += 58; });
      await preview.waitForFunction(() => nodes[1].pdfPreview.page === 3 && nodes[1].pdfPreview.offset > 0.1);
      const state = async () => pdf.evaluate(host => ({
        top: host.scrollTop,
        position: nodes[1].pdfPreview,
        visible: host.querySelector('[aria-label="Page 3 of 4 in Reference.pdf"]')?.getClientRects().length > 0
      }));
      const before = await state();
      assert.equal(before.visible, true);

      const note = preview.locator('#content > .node > .body > .body-content');
      await preview.evaluate(() => {
        select(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      await note.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await preview.waitForFunction(() => document.activeElement === tiptapEditor?.view.dom);
      await preview.keyboard.insertText('Updated ');
      assert.deepEqual(await state(), before);
      await preview.locator('#tbDone').click();
      await note.locator('.live-preview').waitFor();
      assert.match(await note.innerText(), /Updated/);
      assert.deepEqual(await state(), before);
      await pageThree.waitFor();
    } finally {
      await preview.close();
    }
  });

  test('checked undo and redo preserve independent title and subtree updates', async () => {
    const mapPage = await browser.newPage();
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 9, documentId: '4dbe344a-a335-4d59-ab62-ada1a17cb573', nodes: [
          { id: 9801, titleHtml: 'Root' },
          { id: 9802, parentId: 9801, titleHtml: 'Projects' },
          { id: 9803, parentId: 9801, titleHtml: 'Active' },
          { id: 9804, parentId: 9802, titleHtml: 'Project board', branchLayout: 'matrix' },
          { id: 9805, parentId: 9804, titleHtml: 'Inbox' },
          { id: 9806, parentId: 9804, titleHtml: 'Done' },
          { id: 9807, parentId: 9805, titleHtml: 'Card' }
        ] });
        const card = nodes.find(node => node.id === 9807);
        const done = nodes.find(node => node.id === 9806);
        applyDropAction('move', card, { type: 'matrix', parent: done, insertAt: 0, point: { x: 0, y: 0 } });
      });
      const current = () => mapPage.evaluate(() => {
        const card = nodes.find(node => node.id === 9807);
        return [card.parent.id, card.parent.parent.parent.id, card.text];
      });
      const refresh = (rows) => mapPage.evaluate(rows => {
        const map = JSON.parse(MindMap.prepareJmmSave().content);
        rows.forEach(([id, changes]) => Object.assign(map.nodes.find(node => node.id === id), changes));
        loadJsonData(map, { reflowSavedLayout: true, preserveMapHistory: true });
        select(nodes.find(node => node.id === 9807));
      }, rows);
      await refresh([[9804, { parentId: 9803 }], [9807, { titleHtml: 'Remote title' }]]);
      await mapPage.keyboard.press('Control+z');
      assert.deepEqual(await current(), [9805, 9803, 'Remote title']);
      await mapPage.keyboard.press('Control+Shift+z');
      assert.deepEqual(await current(), [9806, 9803, 'Remote title']);
      await refresh([[9807, { parentId: 9805 }]]);
      await mapPage.keyboard.press('Control+z');
      assert.deepEqual(await current(), [9805, 9803, 'Remote title']);
      assert.equal(await mapPage.evaluate(() => history.undo.at(-1)?.command?.change.type), 'move');

      await mapPage.evaluate(() => openTiptapEditor(nodes.find(node => node.id === 9807), 'title'));
      await mapPage.locator('.title .ProseMirror[contenteditable="true"]').fill('Local title');
      await mapPage.locator('#tbDone').click();
      await refresh([[9807, { parentId: 9806 }]]);
      await mapPage.keyboard.press('Control+z');
      assert.deepEqual(await current(), [9806, 9803, 'Remote title']);
      await refresh([[9807, { titleHtml: 'Another device title' }]]);
      await mapPage.keyboard.press('Control+Shift+z');
      assert.deepEqual(await current(), [9806, 9803, 'Another device title']);
      assert.equal(await mapPage.evaluate(() => history.redo.at(-1)?.command?.change.type), 'title');
    } finally {
      await mapPage.close();
    }
  });

  test('a reparent drag stays visible beyond the source body and leaves drop targets reachable', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 720 }, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Reparent preview', nodes: [
          { id: 7910, titleHtml: 'Map', x: 380, y: 200, branchLayout: 'absolute' },
          { id: 7911, titleHtml: 'Source body', parentId: 7910, x: 240, y: 275, rolledUp: false,
            bodyType: 'canvas', bodyW: 250, bodyH: 180 },
          { id: 7912, titleHtml: 'Drag this', parentId: 7911, x: 28, y: 65, inBody: true, isNestedMapRoot: true },
          { id: 7913, titleHtml: 'Destination', parentId: 7910, x: 630, y: 280 }
        ] });
        restoreJmmViewport({ zoom: 0.85, originX: 0, originY: 0, centerX: 470, centerY: 352 });
      });
      const point = async name => {
        const rect = await preview.locator('.titlebar > .title').getByText(name, { exact: true }).boundingBox();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      };
      const touch = await preview.context().newCDPSession(preview);
      const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      const overlay = preview.locator('body > .reparent-drag-preview');
      const start = await point('Drag this');
      const target = await point('Destination');
      const hold = async () => {
        await send('touchStart', [start]);
        await preview.waitForFunction(() => drag?.reparentMode);
      };
      await hold();
      const original = await overlay.locator('.node').boundingBox();
      const between = { x: target.x - 36, y: target.y + 85 };
      await send('touchMove', [between]);
      const moved = await overlay.locator('.node').boundingBox();
      const body = await preview.locator('.canvas-viewport.open').boundingBox();
      assert.ok(moved.x > body.x + body.width);
      assert.ok(Math.abs((moved.x - original.x) - (between.x - start.x)) < 2);
      assert.ok(Math.abs((moved.y - original.y) - (between.y - start.y)) < 2);
      await send('touchCancel', []);
      assert.equal(await overlay.count(), 0);
      assert.equal(await preview.locator('.reparent-drag-source').count(), 0);

      await hold();
      await send('touchMove', [target]);
      assert.equal(await preview.evaluate(({ x, y }) =>
        document.elementFromPoint(x, y)?.closest('.node') === nodes.find(n => n.id === 7913).el, target), true);
      await send('touchEnd', []);
      assert.equal(await overlay.count(), 0);
      await preview.locator('#dropActionMenu').getByRole('button', { name: 'Move', exact: true }).tap();
      assert.deepEqual(await preview.evaluate(() => {
        const node = nodes.find(n => n.id === 7912);
        return [node.parent.id, node._inBody];
      }), [7913, false]);
    } finally {
      await preview.close();
    }
  });

  test('editing a title reflows its source and shadows on the map and in both body types', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Shared title', nodes: [
          { id: 7710, titleHtml: 'Root' },
          { id: 7711, parentId: 7710, titleHtml: 'Source', side: 'left' },
          { id: 7712, parentId: 7711, titleHtml: 'Child', side: 'right' },
          { id: 7721, parentId: 7710, titleHtml: 'Source', shadowSourceId: 7711 },
          { id: 7722, parentId: 7721, titleHtml: 'Child', shadowSourceId: 7712 },
          { id: 7730, parentId: 7710, titleHtml: 'Text host', bodyHtml: '<p>Host text</p>', bodyW: 410, bodyH: 170, rolledUp: false },
          { id: 7731, parentId: 7730, titleHtml: 'Source', shadowSourceId: 7711, inBody: true, isNestedMapRoot: true, x: 28, y: 72 },
          { id: 7732, parentId: 7731, titleHtml: 'Child', shadowSourceId: 7712, inBody: true },
          { id: 7740, parentId: 7710, titleHtml: 'Canvas host', bodyType: 'canvas', bodyW: 400, bodyH: 150, rolledUp: false },
          { id: 7741, parentId: 7740, titleHtml: 'Source', shadowSourceId: 7711, inBody: true, isNestedMapRoot: true, x: 30, y: 45 },
          { id: 7742, parentId: 7741, titleHtml: 'Child', shadowSourceId: 7712, inBody: true }
        ] });
      });
      const read = () => preview.evaluate(() => [7711, 7721, 7731, 7741].map(id => {
        const node = nodes.find(item => item.id === id);
        const title = node.el.querySelector(':scope > .titlebar > .title');
        const width = parseFloat(node.el.style.width);
        const child = node.children[0];
        const path = document.querySelector(`[data-edge-key="tree-${id}-${child.id}"] path`);
        return { label: title.textContent, width, gap: child.x - node.x - width, edgeOffset: path.getPointAtLength(0).x - node.x - width };
      }));
      const rename = async (id, text) => {
        await preview.evaluate(id => {
          const node = nodes.find(item => item.id === id);
          select(node);
          openTiptapEditor(node, 'title');
          tiptapEditor.commands.focus();
        }, id);
        await preview.keyboard.press('Control+a');
        await preview.keyboard.insertText(text);
        await preview.locator('#tbDone').click();
      };
      const first = 'A substantially longer source title';
      await rename(7711, first);
      const expanded = await read();
      assert.ok(expanded.every(view => view.label === first && view.width > 180 && view.gap === 40 && view.edgeOffset === 0), JSON.stringify(expanded));
      await rename(7731, 'Short');
      const contracted = await read();
      assert.ok(contracted.every(view => view.label === 'Short' && view.width < 120 && view.gap === 40 && view.edgeOffset === 0), JSON.stringify(contracted));
      await preview.evaluate(() => doUndo());
      assert.deepEqual(await read(), expanded);
      await preview.evaluate(() => doRedo());
      assert.deepEqual(await read(), contracted);
    } finally {
      await preview.close();
    }
  });

  async function openScrollableBody(preview) {
    await preview.goto(MAP_URL);
    await preview.waitForFunction(() => initComplete);
    await preview.addStyleTag({ content: '.body-content::-webkit-scrollbar { width: 16px; height: 16px; } .body-content::-webkit-scrollbar-thumb { background: #777; }' });
    await preview.evaluate(() => {
      loadJsonData({ schemaVersion: 2, name: 'Scrollport', nodes: [
        { id: 7750, titleHtml: 'Host', bodyW: 246, bodyH: 142, rolledUp: false, bodyHtml: '<p>Host text.</p>' },
        { id: 7751, parentId: 7750, titleHtml: 'Wide and tall nested note', bodyHtml: '<p>Nested body.</p>',
          inBody: true, isNestedMapRoot: true, rolledUp: false, x: 105, y: 68, bodyW: 230, bodyH: 170 }
      ] });
      select(nodes[0]);
      panToNodeInstant(nodes[0]);
    });
    return preview.locator('#content > .node > .body > .body-content');
  }

  test('body scrollbars remain clickable when nested nodes cross both gutters', async () => {
    const scrollbarBrowser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
    try {
      const preview = await scrollbarBrowser.newPage({ viewport: { width: 1000, height: 720 } });
      const host = await openScrollableBody(preview);
      const verify = () => host.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const right = rect.left + element.clientWidth;
        const bottom = rect.top + element.clientHeight;
        const child = nodes.find(item => item.id === 7751).el;
        const childRect = child.getBoundingClientRect();
        const x = (Math.max(childRect.left, rect.left) + right) / 2;
        const y = (Math.max(childRect.top, rect.top) + bottom) / 2;
        const gutterX = (right + rect.right) / 2;
        const gutterY = (bottom + rect.bottom) / 2;
        return {
          gutters: [rect.right - right, rect.bottom - bottom],
          crosses: childRect.right > gutterX && childRect.bottom > gutterY,
          hits: [[x, y], [gutterX, y], [x, gutterY]].map(([px, py]) => child.contains(document.elementFromPoint(px, py)))
        };
      });
      const initial = await verify();
      assert.ok(initial.gutters.every(size => size === 16) && initial.crosses, JSON.stringify(initial));
      assert.deepEqual(initial.hits, [true, false, false]);
      const rect = await host.boundingBox();
      const dragThumb = async (x, y, dx, dy) => {
        await preview.mouse.move(x, y);
        await preview.mouse.down();
        await preview.mouse.move(x + dx, y + dy, { steps: 6 });
        await preview.mouse.up();
      };
      await dragThumb(rect.x + rect.width - 8, rect.y + 26, 0, 50);
      assert.ok(await host.evaluate(element => element.scrollTop > 0), 'Vertical thumb should scroll the note');
      await dragThumb(rect.x + 34, rect.y + rect.height - 8, 52, 0);
      assert.ok(await host.evaluate(element => element.scrollLeft > 0), 'Horizontal thumb should scroll the note');
      await host.evaluate(element => element.scrollTo({ left: 30, top: 40, behavior: 'instant' }));
      await preview.waitForFunction(() => nodes[0].el.querySelector('.body-canvas').style.transform === 'translate(-30px, -40px)');
      const scrolled = await verify();
      assert.ok(scrolled.crosses);
      assert.deepEqual(scrolled.hits, [true, false, false]);
    } finally {
      await scrollbarBrowser.close();
    }
  });

  test('dragging a scrollable note body pans the body with mouse and touch', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 720 }, hasTouch: true });
    try {
      const host = await openScrollableBody(preview);
      const state = () => host.evaluate(element => ({
        inner: [element.scrollLeft, element.scrollTop],
        outer: [canvas.scrollLeft, canvas.scrollTop, pinchScale],
        node: [nodes[1].x, nodes[1].y]
      }));
      const initial = await state();
      const box = await host.boundingBox();
      const x = box.x + 85, y = box.y + 85;
      await preview.mouse.move(x, y);
      await preview.mouse.down();
      await preview.mouse.move(x - 45, y - 55, { steps: 8 });
      await preview.mouse.up();
      const panned = await state();
      assert.deepEqual(panned, { ...initial, inner: [45, 55] });
      await host.evaluate(element => element.scrollTo(0, 0));
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (const distance of [20, 40, 60]) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(() => nodes[0].el.querySelector('.body-content').scrollTop > 20);
      const touched = await state();
      assert.deepEqual(touched.outer, initial.outer);
      assert.deepEqual(touched.node, initial.node);

      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Reading a note', nodes: [
          { id: 7752, titleHtml: 'Long note', bodyW: 260, bodyH: 160, rolledUp: false, bodyHtml: '<p>Paragraph</p>'.repeat(15) }
        ] });
        showCachedPreview(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const reading = host.locator('.live-preview');
      const text = await reading.boundingBox();
      await preview.mouse.move(text.x + 60, text.y + 90);
      await preview.mouse.down();
      await preview.mouse.move(text.x + 60, text.y + 40, { steps: 6 });
      await preview.mouse.up();
      assert.equal(await reading.evaluate(element => element.scrollTop), 50);
    } finally {
      await preview.close();
    }
  });

  test('touch panning beside an embedded PDF stays on the surrounding body in map view', async () => {
    const preview = await browser.newPage({ viewport: { width: 950, height: 720 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const touch = await preview.context().newCDPSession(preview);
      const swipeUp = async (x, y) => {
        const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
        await send('touchStart', [{ x, y }]);
        for (const distance of [16, 32, 48, 64]) await send('touchMove', [{ x, y: y - distance }]);
        await send('touchEnd', []);
      };
      const pdf = preview.locator('.body-canvas > .node.title-hidden > .body');
      const content = pdf.locator(':scope > .pdf-scroll');
      for (const bodyType of ['richtext', 'canvas']) {
        await preview.evaluate(({ bodyType, bytes }) => {
          loadJsonData({ schemaVersion: 2, name: 'Nested panning', nodes: [
            { id: 7760, titleHtml: 'Outer note', bodyType, bodyHtml: '<p>Outer note text</p>',
              bodyW: 385, bodyH: 235, rolledUp: false },
            { id: 7761, parentId: 7760, titleHtml: 'PDF', titleHidden: true, bodyType: 'attachment',
              bodyW: 280, bodyH: 325, inBody: true, isNestedMapRoot: true, x: 45, y: 48,
              rolledUp: false, pdfPreview: { page: 1, offset: 0, open: true },
              attachment: { name: 'Fixture.pdf', mimeType: 'application/pdf', content: bytes } }
          ] });
          selectAndPan(nodes[0]);
        }, { bodyType, bytes: pdfFixture([[480, 720], [480, 720]]).toString('base64') });
        await content.locator('.pdf-page').first().getByRole('img').waitFor();
        const frame = await pdf.boundingBox();
        const x = Math.round(frame.x - 4), y = Math.round(frame.y + 34);
        assert.equal(await preview.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.node') === nodes[0].el, { x, y }), true);
        const state = () => preview.evaluate(() => ({
          top: nodes[0].el.querySelector(':scope > .body > .body-content').scrollTop,
          pan: nodes[0].innerPanY || 0,
          pdfTop: nodes[1].el.querySelector('.pdf-scroll').scrollTop,
          position: [nodes[1].x, nodes[1].y]
        }));
        const initial = await state();
        await swipeUp(x, y);
        const outside = await state();
        assert.ok(bodyType === 'canvas' ? outside.pan < initial.pan - 10 : outside.top > initial.top + 10, JSON.stringify(outside));
        assert.equal(outside.pdfTop, initial.pdfTop);
        assert.deepEqual(outside.position, initial.position);

        const page = await content.locator('.pdf-page').first().boundingBox();
        await swipeUp(Math.round(page.x + 85), Math.round(page.y + 92));
        await preview.waitForFunction(top => nodes[1].el.querySelector('.pdf-scroll').scrollTop > top + 10, outside.pdfTop);
        const inside = await state();
        assert.equal(inside.top, outside.top);
        assert.equal(inside.pan, outside.pan);
        assert.deepEqual(inside.position, outside.position);
      }
    } finally {
      await preview.close();
    }
  });

  test('an embedded PDF shadow displays source text labels at their own page anchors', async () => {
    const preview = await browser.newPage({ viewport: { width: 1100, height: 850 } });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF label projections', nodes: [
          { id: 7800, titleHtml: 'Map' },
          { id: 7801, parentId: 7800, titleHtml: 'Source PDF', bodyW: 320, bodyH: 260, rolledUp: false,
            attachment: { name: 'Projected.pdf', mimeType: 'application/pdf', content },
            pdfPreview: { open: true, page: 1, offset: 0 } },
          { id: 7802, parentId: 7800, titleHtml: 'Reading note', bodyType: 'document', bodyW: 440, bodyH: 385,
            bodyHtml: '<p>Reference below.</p>', rolledUp: false },
          { id: 7803, parentId: 7802, titleHtml: 'PDF shadow', shadowSourceId: 7801,
            inBody: true, isNestedMapRoot: true, x: 40, y: 60, bodyW: 290, bodyH: 245, rolledUp: false,
            pdfPreview: { open: true, page: 2, offset: 0.1 } },
          { id: 7804, parentId: 7801, titleHidden: true, bodyHtml: '<p>Page one label</p>', bodyW: 160, bodyH: 70,
            inBody: true, isNestedMapRoot: true, rolledUp: false, attachmentAnchor: { page: 1, x: 0.2, y: 0.3 } },
          { id: 7805, parentId: 7801, titleHidden: true, bodyHtml: '<p>Page two label</p>', bodyW: 165, bodyH: 86,
            inBody: true, isNestedMapRoot: true, rolledUp: false, attachmentAnchor: { page: 2, x: 0.15, y: 0.27 } },
          { id: 7806, parentId: 7803, shadowSourceId: 7804, titleHidden: true, bodyHtml: '<p>Page one label</p>',
            inBody: true, isNestedMapRoot: true, rolledUp: true },
          { id: 7807, parentId: 7805, titleHidden: true, bodyHtml: '<p>Inside the page two label</p>',
            x: 16, y: 38, bodyW: 150, bodyH: 72, inBody: true, isNestedMapRoot: true, rolledUp: false },
          { id: 7808, parentId: 7803, shadowSourceId: 7805, titleHidden: true, bodyHtml: '<p>Page two label</p>',
            bodyW: 165, bodyH: 86, inBody: true, isNestedMapRoot: true, rolledUp: false,
            attachmentAnchor: { page: 2, x: 0.15, y: 0.27 } },
          { id: 7809, parentId: 7807, titleHtml: 'Third-level object', x: 16, y: 34, inBody: true, isNestedMapRoot: true },
          { id: 7810, parentId: 7804, titleHtml: 'Existing nested object', bodyHtml: '<p>Existing nested content</p>',
            x: 14, y: 27, inBody: true, isNestedMapRoot: true, rolledUp: false },
          { id: 7811, parentId: 7806, shadowSourceId: 7810, titleHtml: 'Existing nested object',
            x: -190, y: -63, inBody: true, isNestedMapRoot: true, rolledUp: true }
        ] });
        selectAndPan(nodes.find(node => node.id === 7802));
      }, pdfFixture([[612, 792], [612, 792]]).toString('base64'));
      const shadow = preview.locator('.body-canvas > .node.shadow').filter({ has: preview.getByText('PDF shadow', { exact: true }) }).first();
      await shadow.getByRole('img', { name: 'Page 2 of 2 in Projected.pdf' }).waitFor();
      const inspect = () => preview.evaluate(() => {
        const source = nodes.find(node => node.id === 7801);
        const shadow = nodes.find(node => node.id === 7803);
        const label = shadow.children.find(child => child._source?.id === 7805);
        const stage = shadow.el.querySelector('.pdf-page[data-pdf-page="2"]')?.getBoundingClientRect();
        const bounds = label?.el.getBoundingClientRect();
        const hit = bounds && document.elementFromPoint(bounds.left + 14, bounds.top + 15);
        return {
          pages: [source.pdfPreview.page, shadow.pdfPreview.page],
          labels: shadow.children.filter(child => child.attachmentAnchor).map(child => [child._source.id, child.attachmentAnchor.page]),
          position: bounds && [(bounds.left - stage.left) / stage.width, (bounds.top - stage.top) / stage.height],
          visible: !!label && label.el.contains(hit),
          nested: label?.children.map(child => child.text)
        };
      });
      const state = await inspect();
      assert.deepEqual(state.pages, [1, 2]);
      assert.deepEqual(state.labels, [[7804, 1], [7805, 2]]);
      assert.ok(state.visible && Math.abs(state.position[0] - 0.15) < 0.01
        && Math.abs(state.position[1] - 0.27) < 0.01, JSON.stringify(state));
      assert.equal(state.nested.length, 1);
      const nested = await preview.evaluate(() => {
        const outer = nodes.find(node => node.id === 7808);
        const inner = outer.children.find(child => child._source?.id === 7807);
        const innerBounds = inner.el.getBoundingClientRect();
        const clip = outer.el.querySelector(':scope > .body > .body-content').getBoundingClientRect();
        const x = innerBounds.left + 18;
        const outside = clip.bottom + 4;
        return {
          inOuterBody: inner.el.parentElement === outer.el.querySelector(':scope > .body > .body-canvas'),
          visible: inner.el.contains(document.elementFromPoint(x, innerBounds.top + 12)),
          clipped: outside < innerBounds.bottom && !inner.el.contains(document.elementFromPoint(x, outside)),
          thirdLevel: inner.children.map(child => [child.text, child.el.parentElement === inner.el.querySelector(':scope > .body > .body-canvas')])
        };
      });
      assert.deepEqual(nested, {
        inOuterBody: true, visible: true, clipped: true, thirdLevel: [['Third-level object', true]]
      });
      assert.deepEqual(await preview.evaluate(() => {
        const repaired = nodes.find(node => node.id === 7811);
        return [repaired.el.parentElement === repaired.parent.el.querySelector(':scope > .body > .body-canvas'),
          repaired.x, repaired.y, repaired.rolledUp];
      }), [true, 14, 27, false]);

      await preview.evaluate(() => {
        const owner = nodes.find(node => node.id === 7805);
        const label = createFloatingAt({ owner, root: nodes[0], x: 12, y: 110 }, 'label');
        openTiptapEditor(label, 'body');
      });
      await preview.waitForFunction(() => document.activeElement === tiptapEditor?.view.dom);
      await preview.keyboard.insertText('New inner label');
      await preview.evaluate(() => closeTiptapEditor());
      const innerLabel = shadow.locator(':scope > .body > .body-canvas > .node > .body > .body-canvas > .node > .body > .body-content')
        .getByText('New inner label', { exact: true });
      assert.equal(await innerLabel.count(), 1);

      await preview.evaluate(() => {
        const source = nodes.find(node => node.id === 7801);
        createFloatingAt({ owner: source, root: nodes[0], x: 50, y: 160,
          attachmentAnchor: { page: 2, x: 0.25, y: 0.49 } }, 'label');
      });
      await preview.waitForFunction(() => document.activeElement === tiptapEditor?.view.dom);
      await preview.keyboard.insertText('New source label');
      await preview.evaluate(() => closeTiptapEditor());
      const newLabel = shadow.locator(':scope > .body > .body-canvas > .node > .body > .body-content')
        .getByText('New source label', { exact: true });
      await newLabel.waitFor();
      await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        selectAndPan(nodes.find(node => node.id === 7802));
      });
      await shadow.getByRole('img', { name: 'Page 2 of 2 in Projected.pdf' }).waitFor();
      assert.equal(await newLabel.count(), 1);
      assert.equal(await innerLabel.count(), 1);
      assert.equal((await inspect()).labels.length, 3);
    } finally {
      await preview.close();
    }
  });

  test('full-screen title accepts a nested attachment drop as a branch child', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 650 } });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Full-screen drop', nodes: [
          { id: 7600, titleHtml: 'Map'},
          { id: 7601, parentId: 7600, titleHtml: 'Photo note', rolledUp: false, bodyW: 380, bodyH: 250 },
          { id: 7602, parentId: 7601, titleHtml: 'Nested file', x: 100, y: 106, inBody: true, isNestedMapRoot: true,
            attachment: { name: 'file.txt', mimeType: 'text/plain', content: btoa('Retained bytes') } }
        ] });
        select(nodes[1]);
        setMaximized(true);
      });
      const title = preview.locator('#maxOverlay .body-canvas .title').filter({ hasText: 'Nested file' });
      const drop = preview.locator('#breadcrumbBar button').filter({ hasText: 'Photo note' });
      await title.hover();
      await preview.mouse.down();
      await preview.waitForFunction(() => drag?.reparentMode);
      const target = await drop.boundingBox();
      await preview.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 });
      await preview.mouse.up();
      await preview.locator('#dropActionMenu').getByRole('button', { name: 'Move' }).click();
      assert.deepEqual(await preview.evaluate(() => {
        const item = nodes.find(n => n.id === 7602);
        return [item.parent.id, item._inBody, item.isNestedMapRoot, atob(item.attachment.content)];
      }), [7601, false, false, 'Retained bytes']);
    } finally {
      await preview.close();
    }
  });

  test('objects in a flowing body leave later text visible and remain reachable by scrolling', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 660 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const metrics = await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Flowing body', nodes: [
          { id: 7620, titleHtml: 'Text body', rolledUp: false, bodyW: 300, bodyH: 140,
            bodyHtml: Array.from({length: 8}, (_, index) => '<p>Document paragraph ' + index + '</p>').join('') },
          { id: 7621, parentId: 7620, titleHtml: 'Image object', inBody: true, isNestedMapRoot: true, x: 30, y: 40 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        drawBodyEdges();
        const host = nodes[0].el.querySelector(':scope > .body > .body-content');
        const last = host.querySelector('p:last-of-type').getBoundingClientRect();
        const initial = nodes[1].el.getBoundingClientRect();
        host.scrollTop = host.scrollHeight;
        return { lastBottom: last.bottom, initialTop: initial.top, scrolled: host.scrollTop };
      });
      assert.ok(metrics.initialTop > metrics.lastBottom, JSON.stringify(metrics));
      assert.ok(metrics.scrolled > 60, JSON.stringify(metrics));
      await preview.waitForFunction(() => {
        const body = nodes[0].el.querySelector(':scope > .body').getBoundingClientRect();
        const child = nodes[1].el.getBoundingClientRect();
        return child.top >= body.top && child.bottom <= body.bottom + 4;
      });
      await preview.locator('.body-canvas .title').tap();
      assert.equal(await preview.evaluate(() => selected?.id), 7621);
    } finally {
      await preview.close();
    }
  });

  test('image node crop keeps the original and saves only retained pixels', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, hasTouch: true, acceptDownloads: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const original = await preview.evaluate(async () => {
        const image = document.createElement('canvas');
        image.width = 320;
        image.height = 180;
        const draw = image.getContext('2d');
        draw.fillStyle = '#fff000';
        draw.fillRect(0, 0, 320, 180);
        draw.fillStyle = '#852da1';
        draw.fillRect(80, 35, 190, 130);
        const bytes = image.toDataURL().split(',')[1];
        loadJsonData({ schemaVersion: 2, name: 'Image crop', nodes: [
          { id: 7570, titleHtml: 'Photograph', rolledUp: false, bodyW: 420, bodyH: 270,
            attachment: { name: 'Photograph.png', mimeType: 'image/png', content: bytes } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        return bytes;
      });
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Crop image' }).click();
      const crop = preview.getByRole('dialog', { name: 'Crop image' });
      await preview.waitForFunction(() => document.querySelector('#imageCropEditor img')?.naturalWidth > 0);
      const nw = await crop.getByRole('button', { name: 'Crop top left' }).boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      const start = { x: nw.x + nw.width / 2, y: nw.y + nw.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + 80, y: start.y + 36 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const se = await crop.getByRole('button', { name: 'Crop bottom right' }).boundingBox();
      await preview.mouse.move(se.x + 10, se.y + 10);
      await preview.mouse.down();
      await preview.mouse.move(se.x - 54, se.y - 26, { steps: 6 });
      await preview.mouse.up();
      await crop.getByRole('button', { name: 'Apply crop' }).click();
      await preview.locator('.attachment-crop-view').waitFor();
      const saved = await preview.evaluate(() => {
        const selectedCrop = nodes[0].imageCrop;
        const archive = MindMap.prepareJmmSave().content;
        loadJsonData(JSON.parse(archive));
        return { selectedCrop, reopened: nodes[0].imageCrop, original: nodes[0].attachment.content };
      });
      assert.ok(Math.abs(saved.selectedCrop.left - .25) < .02 && Math.abs(saved.selectedCrop.right - .8) < .02);
      assert.deepEqual(saved.reopened, saved.selectedCrop);
      assert.equal(saved.original, original);
      await preview.locator('.attachment-more').click();
      const download = preview.waitForEvent('download');
      await preview.getByRole('button', { name: 'Save cropped image' }).click();
      const result = await download;
      assert.equal(result.suggestedFilename(), 'Photograph (cropped).png');
      const data = require('node:fs').readFileSync(await result.path());
      assert.ok(Math.abs(data.readUInt32BE(16) - 176) <= 2);
      assert.ok(Math.abs(data.readUInt32BE(20) - 108) <= 2);
      await preview.locator('.attachment-more').click();
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Crop image' }).click();
      await crop.getByRole('button', { name: 'Reset crop' }).click();
      await crop.getByRole('button', { name: 'Cancel' }).click();
      assert.deepEqual(await preview.evaluate(() => nodes[0].imageCrop), saved.selectedCrop);
    } finally {
      await preview.close();
    }
  });

  test('Android crop save stages a PNG through the native export bridge', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 600 }, hasTouch: true });
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:save-image-export/${owner.id}`;', 'window.cropExportId = owner.id;');
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const image = document.createElement('canvas');
        image.width = 90;
        image.height = 60;
        loadJsonData({ schemaVersion: 2, name: 'Crop export', nodes: [
          { id: 7575, titleHtml: 'Photo', rolledUp: false, bodyW: 270, bodyH: 150,
            attachment: { name: 'Photo.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] },
            imageCrop: { left: .2, top: .1, right: .7, bottom: .9 } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      await preview.locator('.attachment-more').tap();
      await preview.getByRole('button', { name: 'Save cropped image' }).tap();
      await preview.waitForFunction(() => window.cropExportId === 7575);
      const exportFile = await preview.evaluate(() => ({
        metadata: MindMap.prepareNativeImageExport(window.cropExportId),
        firstChunk: MindMap.readNativeExportChunk(0)
      }));
      assert.equal(exportFile.metadata.filename, 'Photo (cropped).png');
      assert.equal(exportFile.metadata.mimeType, 'image/png');
      const png = Buffer.from(exportFile.firstChunk, 'base64');
      assert.equal(png.readUInt32BE(16), 45);
      assert.equal(png.readUInt32BE(20), 48);
    } finally {
      await preview.close();
    }
  });

  test('default PDF bodies show the pages and attachment menu on touch screens', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true');
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const pdf = pdfFixture([[612, 792], [792, 612], [612, 792]]);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF preview', nodes: [
          { id: 2480, titleHtml: 'Root', branchLayout: 'list' },
          { id: 2481, parentId: 2480, titleHtml: 'Review', bodyType: 'attachment',
            attachment: { name: 'Review.pdf', mimeType: 'application/pdf', content },
            pdfInk: { 2: '<svg class="body-ink" width="792" height="612"><polyline stroke="#009900" points="45,90 84,105"/></svg>' } }
        ] });
        selectAndPan(nodes[1]);
      }, pdf.toString('base64'));
      await preview.locator('.node.selected .rollup').tap();
      const reader = preview.locator('.pdf-view');
      const scroller = preview.locator('.pdf-scroll');
      const pageNumber = number => reader.getByText(`${number} / 3`, { exact: true });
      await reader.getByRole('img', { name: 'Page 1 of 3 in Review.pdf' }).waitFor();
      await preview.waitForFunction(() => document.querySelector('.pdf-scroll').clientHeight >= 200);
      const viewport = await scroller.boundingBox();
      const tools = await reader.locator('.pdf-view-tools').boundingBox();
      assert.ok(tools.height < 50 && viewport.y + viewport.height - tools.y - tools.height > 140);
      const before = await scroller.evaluate(el => el.scrollTop);
      const touch = await preview.context().newCDPSession(preview);
      const point = { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height - 26 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      for (let i = 1; i <= 6; i++) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x, y: point.y - 14 * i }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(top => document.querySelector('.pdf-scroll').scrollTop > top + 30, before);
      await scroller.evaluate(el => { el.scrollTop = 0; });
      await pageNumber(1).waitFor();
      const next = reader.getByRole('button', { name: 'Next PDF page' });
      await next.tap();
      await pageNumber(2).waitFor();
      await next.tap();
      await pageNumber(3).waitFor();
      assert.equal(await next.isDisabled(), true);

      const menu = preview.locator('#attachmentMenu');
      await reader.getByRole('button', { name: 'Attachment actions' }).tap();
      for (const name of ['Open attachment', 'Edit attachment', 'Save attachment']) {
        assert.equal(await reader.getByRole('button', { name }).count(), 0);
        await menu.getByRole('button', { name, exact: true }).waitFor();
      }
      await menu.getByRole('button', { name: 'Close PDF view' }).tap();
      await reader.waitFor({ state: 'detached' });
      await preview.getByRole('button', { name: 'View PDF' }).waitFor();
      await preview.getByRole('button', { name: 'Attachment actions' }).tap();
      await menu.getByRole('button', { name: 'Open attachment' }).waitFor();
      assert.equal(await menu.getByRole('button', { name: 'Close PDF view' }).count(), 0);
    } finally {
      await preview.close();
    }
  });

  test('pen and highlighter preferences are kept per map and included in a JMM save', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 760 } });
    const fresh = await browser.newPage();
    const map = { schemaVersion: 2, documentId: '7081beaa-f390-4f50-8ce5-98d6e6116151', name: 'Brush settings',
      nodes: [{ id: 81, titleHtml: 'Brushes', bodyHtml: '<p>Brush settings</p>', rolledUp: false }] };
    try {
      await preview.goto(MAP_URL);
      const defaults = await preview.evaluate(() => readBrushSettings());
      await preview.evaluate(map => {
        loadJsonData(map);
        selectAndPan(nodes[0]);
      }, map);
      await preview.locator('.node.selected > .body > .body-content').dblclick();
      await preview.locator('.node.editing .ProseMirror').waitFor();
      await preview.locator('#editAnnotate').click();
      await preview.locator('#tbPen').click();
      const pen = preview.getByRole('group', { name: 'Pen settings' });
      await pen.getByRole('button', { name: '#1e88e5', exact: true }).click();
      await pen.getByRole('button', { name: 'Pencil', exact: true }).click();
      await pen.getByRole('button', { name: 'Dashed', exact: true }).click();
      await pen.getByRole('slider', { name: 'Thickness' }).fill('6');
      await pen.getByRole('slider', { name: 'Opacity' }).fill('85');
      await preview.locator('#tbHighlighter').click();
      const highlighter = preview.getByRole('group', { name: 'Highlighter settings' });
      await preview.locator('#tbHighlighter').click();
      await highlighter.getByRole('button', { name: '#43a047', exact: true }).click();
      await highlighter.getByRole('slider', { name: 'Thickness' }).fill('24');
      await highlighter.getByRole('slider', { name: 'Opacity' }).fill('42');
      const expected = { pen: { color: '#1e88e5', width: 6, opacity: 0.85, style: 'pencil', dash: '4' },
        highlighter: { color: '#43a047', width: 24, opacity: 0.42 } };
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.deepEqual(saved.brushSettings, expected);
      const isolated = await preview.evaluate(map => {
        loadJsonData({ ...map, documentId: '7081beaa-f390-4f50-8ce5-98d6e6116152' });
        const other = readBrushSettings();
        loadJsonData(map);
        return { other, reopened: readBrushSettings() };
      }, map);
      assert.deepEqual(isolated, { other: defaults, reopened: expected });
      await fresh.goto(MAP_URL);
      assert.deepEqual(await fresh.evaluate(saved => {
        loadJsonData(saved);
        return readBrushSettings();
      }, saved), expected);
    } finally {
      await fresh.close();
      await preview.close();
    }
  });

  test('attachment annotation switches between Pointer and Pen to move a node or label', async () => {
    for (const pdf of [true, false]) {
      const preview = await browser.newPage({ viewport: { width: pdf ? 820 : 393, height: 760 }, hasTouch: !pdf });
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(pdfContent => {
          const picture = document.createElement('canvas');
          picture.width = picture.height = 320;
          const attachment = pdfContent
            ? { name: 'Brief.pdf', mimeType: 'application/pdf', content: pdfContent }
            : { name: 'Picture.png', mimeType: 'image/png', content: picture.toDataURL().split(',')[1] };
          loadJsonData({ schemaVersion: 2, name: 'Markup', nodes: [
            { id: 2480, titleHtml: 'Root', branchLayout: 'list' },
            { id: 2481, parentId: 2480, titleHtml: 'Markup', bodyType: 'attachment', rolledUp: false, attachment }
          ] });
          selectAndPan(nodes[1]);
        }, pdf ? pdfFixture([[612, 792], [612, 792]]).toString('base64') : null);
        const press = button => pdf ? button.click() : button.tap();
        if (pdf) {
          await press(preview.getByRole('button', { name: 'View PDF', exact: true }));
          await preview.getByRole('img', { name: 'Page 1 of 2 in Brief.pdf' }).waitFor();
        }
        const overlay = preview.locator('#inkOverlay');
        await openAttachmentTools(preview);
        assert.equal(await preview.locator('#tbPointer').getAttribute('aria-pressed'), 'true');
        assert.equal(await overlay.isVisible(), false);
        assert.equal(await preview.locator('#annPen').isVisible(), false);
        await press(preview.locator('#tbPen'));
        await overlay.waitFor();
        assert.equal(await preview.getByRole('group', { name: 'Pen settings' }).isVisible(), false);
        assert.equal(await preview.locator('#editBar').isVisible(), false);
        assert.equal(await preview.locator('#annText').isVisible(), false);
        assert.equal(await preview.locator('#imageInkDone').isVisible(), true);

        const input = await preview.context().newCDPSession(preview);
        const draw = async (height, count) => {
          const box = await overlay.boundingBox();
          const x = box.x + box.width * 0.5;
          const y = box.y + box.height * height;
          assert.equal(await preview.evaluate(({ x, y }) => document.elementFromPoint(x, y).id, { x, y }), 'inkOverlay');
          const pen = (type, dx, dy, force) => input.send('Input.dispatchMouseEvent', { type, pointerType: 'pen',
            x: x + dx, y: y + dy, button: type === 'mouseMoved' ? 'none' : 'left',
            buttons: type === 'mouseReleased' ? 0 : 1, force });
          await pen('mousePressed', 0, 0, 0.2);
          await pen('mouseMoved', box.width * 0.12, 5, 0.2);
          await pen('mouseMoved', box.width * 0.25, 12, 0.8);
          await pen('mouseReleased', box.width * 0.25, 12, 0);
          await preview.waitForFunction(expected => inkOverlay.strokes.length === expected, count);
        };
        await draw(0.45, 1);

        const insert = preview.locator('#annPlus');
        const menu = preview.locator('#plusMenu');
        await press(insert);
        await menu.getByRole('button', { name: 'Text label', exact: true }).waitFor();
        await press(insert);
        await menu.waitFor({ state: 'hidden' });
        const chooseInsertion = async () => {
          await press(insert);
          await press(menu.getByRole('button', { name: pdf ? 'Node' : 'Text label', exact: true }));
          await preview.locator('#attachmentPlacementHint').waitFor();
          assert.equal(await preview.evaluate(() => bodyAnnotationNode.children.length), 0);
        };
        await chooseInsertion();
        await press(preview.getByRole('button', { name: 'Cancel', exact: true }));
        await preview.locator('#attachmentPlacementBar').waitFor({ state: 'hidden' });
        await overlay.waitFor();
        await chooseInsertion();

        if (pdf) {
          const box = await overlay.boundingBox();
          await preview.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await preview.mouse.down();
          await preview.mouse.move(box.x + box.width / 2 + 24, box.y + box.height / 2, { steps: 3 });
          await preview.mouse.up();
          assert.deepEqual(await preview.evaluate(() => [bodyAnnotationNode.children.length, inkOverlay.strokes.length]), [0, 1]);
          await press(preview.getByRole('button', { name: 'Next PDF page', exact: true }));
          await preview.getByRole('img', { name: 'Page 2 of 2 in Brief.pdf' }).waitFor();
        }

        const stage = preview.locator(pdf ? '.pdf-page[data-pdf-page="2"]' : '.image-page');
        const tap = await stage.evaluate(stage => {
          const rect = stage.getBoundingClientRect();
          const viewport = stage.closest('.pdf-scroll, .image-scroll').getBoundingClientRect();
          const x = (Math.max(rect.left, viewport.left) + Math.min(rect.right, viewport.right)) / 2;
          const y = (Math.max(rect.top, viewport.top) + Math.min(rect.bottom, viewport.bottom)) / 2;
          return { x, y, relativeX: (x - rect.left) / rect.width, relativeY: (y - rect.top) / rect.height };
        });
        if (pdf) await preview.mouse.click(tap.x, tap.y);
        else await preview.touchscreen.tap(tap.x, tap.y);
        await preview.locator('#annBar').waitFor({ state: 'hidden' });
        const inserted = await preview.evaluate(() => ({
          anchor: selected.attachmentAnchor, parent: selected.parent?.id,
          label: !!selected.titleHidden, field: editingField
        }));
        assert.equal(inserted.anchor.page, pdf ? 2 : 0);
        assert.ok(Math.abs(inserted.anchor.x - tap.relativeX) < 0.02 && Math.abs(inserted.anchor.y - tap.relativeY) < 0.02);
        assert.equal(inserted.parent, 2481);
        assert.equal(inserted.label, !pdf);
        assert.equal(inserted.field, pdf ? 'title' : 'body');
        const text = pdf ? 'Page note' : 'Image label';
        await preview.locator('.node.editing .ProseMirror').fill(text);
        const id = await preview.evaluate(() => editingNode.id);
        await press(preview.locator('#tbDone'));
        await overlay.waitFor();
        const pointer = preview.getByRole('button', { name: 'Pointer', exact: true });
        await press(pointer);
        assert.equal(await pointer.getAttribute('aria-pressed'), 'true');
        await overlay.waitFor({ state: 'hidden' });
        assert.equal(await preview.locator('#annText').isVisible(), false);
        assert.equal(await preview.locator('#editBar').isVisible(), false);
        assert.equal(await preview.evaluate(() => document.querySelector('.body-canvas').inert), false);
        if (pdf) {
          const scrollport = preview.locator('.pdf-scroll');
          const scrollTop = await scrollport.evaluate(el => el.scrollTop);
          const box = await scrollport.boundingBox();
          await preview.mouse.move(box.x + 18, box.y + box.height - 18);
          await preview.mouse.down();
          await preview.mouse.move(box.x + 18, box.y + box.height + 22, { steps: 5 });
          await preview.mouse.up();
          assert.ok(await scrollport.evaluate(el => el.scrollTop) < scrollTop);
          await scrollport.evaluate((el, top) => { el.scrollTop = top; }, scrollTop);
        }

        const item = preview.locator('.body-canvas > .node').filter({ hasText: text });
        const grip = item.locator(pdf ? '.title' : '.live-preview');
        if (pdf) await grip.click({ position: { x: 12, y: 10 } });
        else await grip.tap({ position: { x: 12, y: 10 } });
        assert.equal(await preview.evaluate(() => selected.id), id);
        const itemBox = await grip.boundingBox();
        const pageBox = await stage.boundingBox();
        const start = { x: Math.round(itemBox.x + 12), y: Math.round(itemBox.y + 10) };
        const dx = -23;
        const dy = 20;
        if (pdf) {
          await preview.mouse.move(start.x, start.y);
          await preview.mouse.down();
          await preview.mouse.move(start.x + dx, start.y + dy, { steps: 4 });
          await preview.mouse.up();
        } else {
          const touch = await preview.context().newCDPSession(preview);
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + dx, y: start.y + dy }] });
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        }
        const moved = await preview.evaluate(() => ({
          anchor: selected.attachmentAnchor, text: selected.el.textContent.trim()
        }));
        assert.equal(moved.anchor.page, inserted.anchor.page);
        assert.ok(Math.abs(moved.anchor.x - inserted.anchor.x - dx / pageBox.width) < 0.02);
        assert.ok(Math.abs(moved.anchor.y - inserted.anchor.y - dy / pageBox.height) < 0.02);
        assert.ok(moved.text.includes(text));

        await press(preview.getByRole('button', { name: 'Pen', exact: true }));
        await overlay.waitFor();
        assert.equal(await pointer.getAttribute('aria-pressed'), 'false');
        const resumed = await preview.evaluate(text => ({
          owner: bodyAnnotationNode.id, page: MindMap.pdfAnnotationSurface(bodyAnnotationNode)?.page ?? 0,
          text: bodyAnnotationNode.children[0].el.textContent.includes(text),
          strokes: inkOverlay.strokes.length
        }), text);
        assert.deepEqual(resumed, { owner: 2481, page: pdf ? 2 : 0, text: true, strokes: pdf ? 0 : 1 });
        await draw(0.65, pdf ? 1 : 2);
        await press(preview.locator('#imageInkDone'));
        await overlay.waitFor({ state: 'hidden' });
        assert.equal(await preview.evaluate(() => selected.el.querySelector(':scope > .body > .body-canvas').inert), false);
        if (pdf) assert.deepEqual(await preview.evaluate(() => Object.keys(selected.pdfInk)), ['1', '2']);
        const reopened = await preview.evaluate(({ id, pdf }) => {
          loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
          const owner = nodes.find(node => node.id === 2481);
          const strokes = loadInk(owner, pdf ? owner.pdfInk[1] : owner.bodyHtml);
          return { anchor: nodes.find(node => node.id === id).attachmentAnchor,
            pressure: [strokes[0].pressures[0], strokes[0].pressures.at(-1)].map(value => Math.round(value * 10) / 10) };
        }, { id, pdf });
        assert.deepEqual(reopened, { anchor: moved.anchor, pressure: [0.2, 0.8] });
      } finally {
        await preview.close();
      }
    }
  });

  test('two fingers pan and zoom a PDF during annotation without writing ink', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF annotation gestures', nodes: [
          { id: 2480, titleHtml: 'Root', branchLayout: 'list' },
          { id: 2481, parentId: 2480, titleHtml: 'Review', bodyType: 'attachment', rolledUp: false,
            attachment: { name: 'Review.pdf', mimeType: 'application/pdf', content } }
        ] });
        selectAndPan(nodes[1]);
      }, pdfFixture([[612, 792], [612, 792], [612, 792]]).toString('base64'));
      await preview.getByRole('button', { name: 'View PDF', exact: true }).tap();
      const pages = preview.locator('.pdf-page');
      const first = pages.first();
      await first.getByRole('img').waitFor();
      await beginAttachmentPen(preview);
      const overlay = preview.locator('#inkOverlay');
      await overlay.waitFor();

      const touch = await preview.context().newCDPSession(preview);
      const send = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
      const fingers = (x, y, gap) => [{ x: x - gap, y, id: 0 }, { x: x + gap, y, id: 1 }];
      const box = await overlay.boundingBox();
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      const state = () => preview.evaluate(() => {
        const scroller = document.querySelector('.pdf-scroll');
        const { x, y, width, height } = scroller.querySelector('.pdf-page').getBoundingClientRect();
        return { x, y, width, height, left: scroller.scrollLeft, top: scroller.scrollTop,
          outerView: [canvas.scrollLeft, canvas.scrollTop, pinchScale], annotating: editorAnnotating,
          strokes: inkOverlay.strokes.map(stroke => stroke.pts), undo: inkOverlay.history?.undo.length };
      });
      const before = await state();
      await send('touchStart', [{ x: x - 52, y, id: 0 }]);
      await send('touchMove', [{ x: x - 40, y, id: 0 }]);
      await send('touchStart', fingers(x, y, 40));
      await send('touchMove', fingers(x, y, 80));
      await send('touchEnd', []);
      const zoomed = await state();
      assert.ok(Math.abs(zoomed.width / before.width - 2) < 0.02, JSON.stringify(zoomed));
      assert.ok(Math.abs((x - zoomed.x) - 2 * (x - before.x)) < 3, JSON.stringify({ before, zoomed }));
      assert.ok(Math.abs((y - zoomed.y) - 2 * (y - before.y)) < 3, JSON.stringify({ before, zoomed }));
      assert.deepEqual(zoomed.outerView, before.outerView);
      assert.deepEqual(zoomed.strokes, []);
      assert.equal(zoomed.undo, before.undo);

      await send('touchStart', fingers(x, y, 40));
      await send('touchMove', fingers(x - 25, y - 50, 40));
      await send('touchEnd', []);
      const panned = await state();
      assert.ok(panned.left > zoomed.left + 15 && panned.top > zoomed.top + 40);
      assert.equal(panned.width, zoomed.width);
      assert.equal(panned.annotating, true);
      assert.deepEqual(panned.strokes, []);
      assert.equal(panned.undo, before.undo);

      // Scroll to the next page while ink mode stays active, then draw on that page.
      await preview.locator('.pdf-scroll').evaluate(body => {
        const stage = body.querySelectorAll('.pdf-page')[1];
        const tools = body.querySelector('.pdf-view-tools');
        body.scrollTop += stage.getBoundingClientRect().top - tools.getBoundingClientRect().bottom;
      });
      const second = pages.nth(1);
      await second.getByRole('img').waitFor();
      const secondBox = await second.boundingBox();
      const toolbar = await preview.locator('.pdf-view-tools').boundingBox();
      const start = { x, y: Math.round(Math.max(secondBox.y, toolbar.y + toolbar.height) + 30) };
      await send('touchStart', [start]);
      await send('touchMove', [{ x: start.x + 28, y: start.y + 12 }]);
      await send('touchEnd', []);
      const stroke = (await state()).strokes;
      assert.equal(stroke.length, 1);
      assert.ok(Math.abs(stroke[0][0][0] - (start.x - secondBox.x) * 612 / secondBox.width) < 2);
      await preview.locator('#imageInkDone').tap();
      assert.equal(await first.locator('svg.body-ink polyline').count(), 0);
      assert.equal(await second.locator('svg.body-ink polyline').count(), 1);
      await preview.getByRole('button', { name: 'Attachment actions' }).tap();
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Close PDF view' }).waitFor();
    } finally {
      await preview.close();
    }
  });

  test('image and PDF preview menus insert text labels anchored to the attachment', async () => {
    for (const pdf of [false, true]) {
      const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
      preview.setDefaultTimeout(10000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(pdfBytes => {
          const image = document.createElement('canvas');
          image.width = 320;
          image.height = 1100;
          image.getContext('2d').fillRect(0, 0, 320, 1100);
          const attachment = pdfBytes ? { name: 'Plan.pdf', mimeType: 'application/pdf', content: pdfBytes }
            : { name: 'Plan.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] };
          loadJsonData({ schemaVersion: 2, name: 'Media labels', nodes: [
            { id: 2540, titleHtml: 'Plan', attachment, bodyW: 340, bodyH: 272, rolledUp: false }
          ] });
          selectAndPan(nodes[0]);
        }, pdf ? pdfFixture([[612, 792], [612, 792]]).toString('base64') : null);
        if (pdf) {
          await preview.getByRole('button', { name: 'View PDF', exact: true }).tap();
          await preview.getByRole('img', { name: 'Page 1 of 2 in Plan.pdf' }).waitFor();
          await preview.getByRole('button', { name: 'Next PDF page' }).tap();
          await preview.getByRole('img', { name: 'Page 2 of 2 in Plan.pdf' }).waitFor();
          await preview.locator('#tbMax').tap();
          await preview.waitForFunction(() => editorMaximized && !document.querySelector('.full-screen-motion'));
        } else {
          await preview.waitForFunction(() => MindMap.imageAnnotationSurface(nodes[0]));
        }
        const stage = preview.locator(pdf ? '.pdf-page[data-pdf-page="2"]' : '.image-page');
        const scroller = preview.locator(pdf ? '.pdf-scroll' : '.image-scroll');
        const { press, expectedAnchor } = await stage.evaluate(stage => {
          const view = stage.closest('.body-content');
          view.scrollTop += stage.getBoundingClientRect().top - view.getBoundingClientRect().top + 12;
          const stageRect = stage.getBoundingClientRect();
          const tools = view.querySelector('.pdf-view-tools')?.getBoundingClientRect();
          const press = { x: stageRect.left + 50, y: Math.max(stageRect.top, tools?.bottom ?? view.getBoundingClientRect().top) + 84 };
          return { press, expectedAnchor: { x: (press.x - stageRect.left) / stageRect.width,
            y: (press.y - stageRect.top) / stageRect.height } };
        });
        const touch = await preview.context().newCDPSession(preview);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [press] });
        const menu = preview.locator('.type-menu');
        const label = menu.getByRole('button', { name: 'Text label', exact: true });
        await label.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await label.tap();
        await preview.locator('.ProseMirror[contenteditable="true"]').fill('Review this area');
        await preview.getByRole('button', { name: 'Done', exact: true }).tap();

        const node = preview.locator('.body-canvas > .node.title-hidden');
        const body = node.locator(':scope > .body > .body-content');
        await body.getByText('Review this area', { exact: true }).dblclick();
        assert.equal(await preview.evaluate(() => editingField), 'body');
        assert.ok(await node.locator(':scope > .titlebar > .title').isHidden());
        await body.locator('.ProseMirror[contenteditable="true"]').fill('Review this area again');
        await preview.getByRole('button', { name: 'Done', exact: true }).tap();

        const read = () => node.evaluate(el => {
          const note = nodes.find(item => item.el === el);
          const { x, y } = el.getBoundingClientRect();
          return { x, y, anchor: note.attachmentAnchor, parent: note.parent.id,
            title: note.titleHtml, hidden: el.hasAttribute('data-outside-attachment') };
        });
        const placed = await read();
        assert.equal(placed.title, '');
        assert.equal(placed.parent, 2540);
        assert.equal(placed.anchor.page, pdf ? 2 : 0);
        assert.ok(Math.abs(placed.anchor.x - expectedAnchor.x) < 0.01 && Math.abs(placed.anchor.y - expectedAnchor.y) < 0.01,
          JSON.stringify({ expectedAnchor, placed }));
        const projected = await stage.evaluate((element, anchor) => {
          const rect = element.getBoundingClientRect();
          return { x: rect.left + rect.width * anchor.x, y: rect.top + rect.height * anchor.y };
        }, placed.anchor);
        assert.ok(Math.abs(placed.x - projected.x) < 3 && Math.abs(placed.y - projected.y) < 3,
          JSON.stringify({ projected, placed }));
        const scrolled = await scroller.evaluate((el, pdf) => {
          const before = el.scrollTop;
          el.scrollTop += pdf ? -35 : 35;
          return el.scrollTop - before;
        }, pdf);
        assert.ok(Math.abs(scrolled) >= 30);
        await preview.waitForFunction(y => Math.abs(document.querySelector('.body-canvas > .node').getBoundingClientRect().top - y) < 3, placed.y - scrolled);

        await preview.evaluate(() => {
          const size = MindMap.prepareNativeJmm();
          const bytes = new Uint8Array(size);
          for (let offset = 0; offset < size; offset += 256 * 1024) {
            bytes.set(fflate.strToU8(atob(MindMap.readNativeExportChunk(offset)), true), offset);
          }
          MindMap.beginNativeJmm();
          for (let offset = 0; offset < size; offset += 256 * 1024) {
            MindMap.appendNativeJmmChunk(btoa(fflate.strFromU8(bytes.subarray(offset, offset + 256 * 1024), true)));
          }
          MindMap.stageNativeJmm('Media labels.jmm');
          MindMap.openNativeJmm(null);
          selectAndPan(nodes[0]);
          if (nodes[0].rolledUp) nodes[0].setRolled(false, { animate: false });
        });
        await node.getByText('Review this area again', { exact: true }).waitFor({ state: 'attached' });
        await preview.waitForFunction(() => !document.querySelector('.body-canvas > .node')?.hasAttribute('data-outside-attachment'));
        assert.deepEqual((await read()).anchor, placed.anchor);
      } finally {
        await preview.close();
      }
    }
  });

  test('PDF labels scale with the page across full-screen, pinch zoom and reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 800, height: 720 }, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF label scale', nodes: [
          { id: 2550, titleHtml: 'Plan', bodyW: 330, bodyH: 280, rolledUp: false,
            attachment: { name: 'Plan.pdf', mimeType: 'application/pdf', content } },
          { id: 2551, parentId: 2550, type: 'floating', bodyType: 'richtext', inBody: true, isNestedMapRoot: true,
            titleHidden: true, pillShape: 'unframed', bodyHtml: '<p>Scale this label</p>', rolledUp: false,
            attachmentAnchor: { page: 1, x: 0.17, y: 0.23 } }
        ] });
        selectAndPan(nodes[0]);
      }, pdfFixture([[612, 792]]).toString('base64'));
      const label = preview.locator('.body-canvas > .node.title-hidden');
      const pageImage = preview.getByRole('img', { name: 'Page 1 of 1 in Plan.pdf' });
      const measure = () => label.evaluate(el => {
        const stage = el.parentElement.parentElement.querySelector('.pdf-page').getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(el.querySelector(':scope > .body > .body-content p'));
        return {
          pageWidth: stage.width, labelWidth: box.width, labelHeight: box.height,
          textWidth: text.getBoundingClientRect().width,
          x: (box.left - stage.left) / stage.width, y: (box.top - stage.top) / stage.height
        };
      });
      const compareScale = (before, after) => {
        const scale = after.pageWidth / before.pageWidth;
        for (const key of ['labelWidth', 'labelHeight', 'textWidth']) {
          assert.ok(Math.abs(after[key] - before[key] * scale) < 2, JSON.stringify({ key, before, after }));
        }
        assert.ok(Math.abs(after.x - before.x) < 0.005 && Math.abs(after.y - before.y) < 0.005);
      };
      await pageImage.waitFor();
      await preview.waitForFunction(() => document.querySelector('.body-canvas > .node[data-attachment-positioned]:not([data-outside-attachment])'));
      const inline = await measure();
      await preview.locator('#tbMax').click();
      await preview.waitForFunction(() => editorMaximized && !document.querySelector('.full-screen-motion'));
      const full = await measure();
      assert.ok(full.pageWidth > inline.pageWidth * 1.5);
      compareScale(inline, full);

      await beginAttachmentPen(preview);
      const overlay = preview.locator('#inkOverlay');
      await overlay.waitFor();
      const touch = await preview.context().newCDPSession(preview);
      const box = await overlay.boundingBox();
      const fingers = gap => [-gap, gap].map((offset, id) => ({
        x: Math.round(box.x + box.width / 2) + offset, y: Math.round(box.y + 50), id
      }));
      const pinch = async (before, after) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(before).slice(0, 1) });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(before) });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(after) });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      await pinch(50, 75);
      const zoomed = await measure();
      assert.ok(Math.abs(zoomed.pageWidth / full.pageWidth - 1.5) < 0.02, JSON.stringify({ full, zoomed }));
      compareScale(full, zoomed);
      await pinch(75, 50);
      await preview.locator('#imageInkDone').tap();

      await preview.locator('#tbBack').click();
      await preview.waitForFunction(() => !editorMaximized && !document.querySelector('.full-screen-motion'));
      compareScale(inline, await measure());

      const savedReference = await preview.evaluate(() => {
        const size = MindMap.prepareNativeJmm();
        const bytes = MindMap.readNativeExportChunk(0);
        if (size > 256 * 1024) throw new Error('Unexpectedly large PDF fixture');
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(bytes);
        MindMap.stageNativeJmm('PDF label scale.jmm');
        MindMap.openNativeJmm(null);
        selectAndPan(nodes[0]);
        return nodes[0].pdfOverlayReferenceWidth;
      });
      assert.ok(Math.abs(savedReference - inline.pageWidth) < 1);
      await pageImage.waitFor();
      await preview.locator('#tbMax').click();
      await preview.waitForFunction(() => editorMaximized && !document.querySelector('.full-screen-motion'));
      compareScale(full, await measure());
    } finally {
      await preview.close();
    }
  });

  test('attachment branches with empty bodies stay lipless and reachable in the scrolled preview', async () => {
    for (const pdf of [false, true]) {
      const preview = await browser.newPage({ viewport: { width: 393, height: 760 }, isMobile: true, hasTouch: true });
      preview.setDefaultTimeout(10000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(pdfBytes => {
          const image = document.createElement('canvas');
          image.width = 240;
          image.height = 1600;
          const attachment = pdfBytes ? { name: 'Targets.pdf', mimeType: 'application/pdf', content: pdfBytes }
            : { name: 'Targets.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] };
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 2560, titleHtml: 'Targets', attachment, branchLayout: pdfBytes ? 'horizontal' : 'list',
              bodyW: 220, bodyH: 180, rolledUp: false }
          ] });
          selectAndPan(nodes[0]);
        }, pdf ? pdfFixture([[612, 792], [612, 792], [612, 792]]).toString('base64') : null);
        if (pdf) {
          await preview.getByRole('button', { name: 'View PDF', exact: true }).tap();
          await preview.getByRole('img', { name: 'Page 2 of 3 in Targets.pdf' }).waitFor();
        } else {
          await preview.waitForFunction(() => MindMap.imageAnnotationSurface(nodes[0]));
        }
        const stage = preview.locator(pdf ? '.pdf-page[data-pdf-page="2"]' : '.image-page');
        const point = await stage.evaluate(stage => {
          const host = stage.closest('.body-content');
          const rect = stage.getBoundingClientRect();
          host.scrollTop += rect.top + rect.height * 0.55 - host.getBoundingClientRect().top - 74;
          const visible = stage.getBoundingClientRect();
          return { x: visible.left + 60, y: visible.top + visible.height * 0.55 };
        });
        const touch = await preview.context().newCDPSession(preview);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        const create = preview.locator('.type-menu').getByRole('button', { name: 'Node', exact: true });
        await create.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await create.tap();
        const rootId = await preview.evaluate(() => selected.id);
        await preview.keyboard.press('Tab');
        await preview.keyboard.press('Tab');

        const branch = () => preview.evaluate(rootId => collectSubtree(nodes.find(node => node.id === rootId)).map(node => ({
          id: node.id, lip: node.el.classList.contains('has-body')
        })), rootId);
        const created = await branch();
        assert.equal(created.length, 3);
        assert.ok(created.every(node => !node.lip));
        for (const { id } of created) {
          await preview.evaluate(id => selectAndPan(nodes.find(node => node.id === id)), id);
          await preview.waitForFunction(id => {
            const node = nodes.find(item => item.id === id);
            const host = node.el.parentElement.parentElement.querySelector(':scope > .body-content');
            const view = host.getBoundingClientRect();
            const pill = node.el.querySelector(':scope > .titlebar').getBoundingClientRect();
            const x = Math.max(pill.left, view.left) + 6;
            const y = Math.max(pill.top, view.top) + 6;
            return host.scrollTop > host.clientHeight && x < view.right && y < view.bottom
              && document.elementFromPoint(x, y)?.closest('.node') === node.el;
          }, id);
        }
        await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
        assert.deepEqual(await branch(), created);
      } finally {
        await preview.close();
      }
    }
  });

  test('PDF annotations follow the page and survive JMM export and reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 740 } });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const pdf = pdfFixture([[612, 792], [792, 612]]);
      await preview.evaluate(content => {
        loadJsonData({ schemaVersion: 2, name: 'PDF markup', nodes: [
          { id: 2480, titleHtml: 'Root', branchLayout: 'list' },
          { id: 2481, parentId: 2480, titleHtml: 'Original PDF', bodyType: 'attachment',
            attachment: { name: 'Brief.pdf', mimeType: 'application/pdf', content } },
          { id: 2482, parentId: 2480, titleHtml: 'PDF shadow', shadowSourceId: 2481,
            bodyType: 'attachment', rolledUp: false, bodyW: 430, bodyH: 345 }
        ] });
        selectAndPan(nodes[2]);
      }, pdf.toString('base64'));
      await preview.getByRole('button', { name: 'View PDF', exact: true }).click();
      const reader = preview.locator('.pdf-view');
      const pageImage = number => reader.getByRole('img', { name: `Page ${number} of 2 in Brief.pdf` });
      const pageInk = number => reader.locator('.pdf-page').nth(number - 1).locator(':scope > svg.body-ink polyline');
      await pageImage(1).waitFor();
      const rendered = await pageImage(1).evaluate(canvas => {
        const context = canvas.getContext('2d');
        return [...context.getImageData(180, 320, 1, 1).data];
      });
      assert.deepEqual(rendered, [0, 0, 0, 255]);

      const draw = async (x, y) => {
        await beginAttachmentPen(preview);
        const surface = reader.locator('#inkOverlay');
        const box = await surface.boundingBox();
        await preview.mouse.move(box.x + x, box.y + y);
        await preview.mouse.down();
        await preview.mouse.move(box.x + x + 55, box.y + y + 20, { steps: 5 });
        await preview.mouse.up();
      };
      await draw(35, 32);
      const recovery = await preview.evaluate(() => {
        const size = MindMap.prepareNativeRecovery();
        const bytes = new Uint8Array(size);
        for (let cursor = 0; cursor < size; cursor += 256 * 1024) {
          bytes.set(Uint8Array.from(atob(MindMap.readNativeRecoveryChunk(cursor)), char => char.charCodeAt(0)), cursor);
        }
        MindMap.finishNativeRecovery(true);
        const map = JSON.parse(fflate.strFromU8(fflate.unzipSync(bytes)['map.json']));
        return { ink: map.nodes.find(node => node.id === 2481).pdfInk, draft: map.recovery.draft };
      });
      assert.match(recovery.ink[1], /<polyline/);
      assert.equal(recovery.draft, undefined);

      await preview.locator('#imageInkDone').click();
      const body = preview.locator('.node.selected > .body > .pdf-scroll');
      const bodyBox = await body.boundingBox();
      await preview.mouse.move(bodyBox.x + 70, bodyBox.y + 180);
      await preview.mouse.wheel(0, 730);
      await reader.getByText('2 / 2', { exact: true }).waitFor();
      await pageImage(2).waitFor();
      assert.equal(await pageInk(2).count(), 0);
      await draw(96, 39);
      await preview.locator('#imageInkDone').click();
      const second = await pageInk(2).getAttribute('points');

      const rollup = preview.locator('.node.selected > .titlebar > .rollup');
      await rollup.click();
      await reader.waitFor({ state: 'detached' });
      await rollup.click();
      await reader.getByText('2 / 2', { exact: true }).waitFor();
      assert.equal(await pageInk(2).getAttribute('points'), second);
      await reader.getByRole('button', { name: 'Previous PDF page' }).click();
      await reader.getByText('1 / 2', { exact: true }).waitFor();
      const first = await pageInk(1).getAttribute('points');
      assert.notEqual(first, second);

      await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
      await preview.locator('#maxOverlay .pdf-view').waitFor();
      assert.equal(await pageInk(1).getAttribute('points'), first);
      assert.equal(await pageInk(1).locator('..').getAttribute('viewBox'), '0 0 612 792');
      await preview.locator('#tbBack').click();
      await preview.waitForFunction(() => !editorMaximized);

      const download = await downloadMapArchive(preview);
      const bytes = await readFile(await download.path());
      const archivePdf = await preview.evaluate(bytes => {
        const archive = fflate.unzipSync(Uint8Array.from(bytes));
        const map = JSON.parse(fflate.strFromU8(archive['map.json']));
        const owner = map.nodes.find(node => node.id === 2481);
        const shadow = map.nodes.find(node => node.id === 2482);
        return { pdf: [...archive[owner.attachment.content]], ownerPages: Object.keys(owner.pdfInk), shadowInk: shadow.pdfInk };
      }, [...bytes]);
      assert.deepEqual(Buffer.from(archivePdf.pdf), pdf);
      assert.deepEqual(archivePdf.ownerPages, ['1', '2']);
      assert.equal(archivePdf.shadowInk, undefined);

      const picker = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').click();
      await preview.getByRole('button', { name: 'Import JMM', exact: true }).click();
      await (await picker).setFiles({ name: 'PDF markup.jmm', buffer: bytes, mimeType: 'application/vnd.mindmap.jmm' });
      await preview.getByRole('dialog', { name: 'My maps' }).waitFor({ state: 'hidden' });
      const rolled = await preview.evaluate(() => {
        const shadow = nodes.find(node => node.id === 2482);
        selectAndPan(shadow);
        return shadow.rolledUp;
      });
      if (rolled) await preview.locator('.node.selected > .titlebar > .rollup').click();
      await pageImage(1).waitFor();
      assert.equal(await pageInk(1).getAttribute('points'), first);
      await reader.getByRole('button', { name: 'Next PDF page' }).click();
      await reader.getByText('2 / 2', { exact: true }).waitFor();
      assert.equal(await pageInk(2).getAttribute('points'), second);
      assert.equal(await pageInk(2).locator('..').getAttribute('viewBox'), '0 0 792 612');
    } finally {
      await preview.close();
    }
  });

  test('annotated PDF saves, previews, and packages all pages with their attachment', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, acceptDownloads: true });
    preview.setDefaultTimeout(15000);
    const original = pdfFixture([[612, 792], [470, 610, 90, [20, 30, 450, 590]], [300, 520]], 'Original searchable text');
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        const ink = (w, h, color) => `<svg class="body-ink" width="${w}" height="${h}">
          <polyline points="40,75 135,75" fill="none" stroke="${color}" stroke-width="12"/></svg>`;
        loadJsonData({ schemaVersion: 2, name: 'Multi-page export', nodes: [
          { id: 7580, titleHtml: 'Page Alignment Targets', rolledUp: false, bodyW: 370, bodyH: 260,
            attachment: { name: 'Targets.pdf', mimeType: 'application/pdf', content },
            pdfInk: { 1: ink(612, 792, '#ed1414'), 2: ink(560, 430, '#144fea') }, pdfOverlayReferenceWidth: 340 },
          { id: 7581, parentId: 7580, titleHtml: 'New map', titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p><span style="font-family: Courier New, monospace; font-size: 22px; color: #bd1338">Rotated label</span></p>',
            bodyW: 220, bodyH: 108, rolledUp: false, inBody: true, isNestedMapRoot: true,
            background: { type: 'both', color: '#fff4a3', pattern: 'repeating-linear-gradient(0deg, transparent 0px, transparent 8px, #008000 8px, #008000 10px)' },
            attachmentAnchor: { page: 2, x: 0.30, y: 0.43 } },
          { id: 7582, parentId: 7581, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<svg class="body-ink" width="135" height="100"><rect x="20" y="28" width="60" height="66" fill="#b5179e"/></svg><p>Nested text label</p>',
            inBody: true, isNestedMapRoot: true, x: 36, y: 52, bodyW: 135, bodyH: 100, rolledUp: false,
            background: { type: 'color', color: '#aad8ff' } },
          { id: 7583, parentId: 7580, titleHidden: true, pillShape: 'unframed', bodyHtml: '<p>✓ Check</p>',
            rolledUp: false, inBody: true, isNestedMapRoot: true, attachmentAnchor: { page: 1, x: 0.62, y: 0.32 } },
          { id: 7584, parentId: 7581, titleHidden: true, bodyHtml: '<p>Outside the label frame</p>',
            inBody: true, isNestedMapRoot: true, x: 36, y: 125, rolledUp: false,
            background: { type: 'color', color: '#b5179e' } },
          { id: 7585, parentId: 7580, titleHtml: 'Review notes', bodyHtml: '<p>Ordinary note beside the PDF.</p>' }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]);
      }, original.toString('base64'));
      const download = async button => {
        const [result] = await Promise.all([preview.waitForEvent('download'), button.click()]);
        return { name: result.suggestedFilename(), bytes: await readFile(await result.path()) };
      };
      const attachmentAction = async name => {
        await preview.getByRole('button', { name: 'Attachment actions', exact: true }).click();
        return preview.locator('#attachmentMenu').getByRole('button', { name, exact: true });
      };
      assert.deepEqual((await download(await attachmentAction('Save attachment'))).bytes, original);
      const annotated = await download(await attachmentAction('Save attachment with annotations'));
      assert.match(annotated.name, /annotated.*\.pdf$/);
      assert.notDeepEqual(annotated.bytes, original);
      const shareAction = async name => {
        await preview.locator('.node.selected > .titlebar > .dots').click();
        await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
        return preview.locator('#shareMenu').getByRole('button', { name, exact: true });
      };
      const shared = await download(await shareAction('PDF'));
      assert.deepEqual(shared.bytes, annotated.bytes);
      assert.equal(preview.context().pages().length, 1);
      const pdf = await preview.evaluate(async base64 => {
        const files = fflate.unzipSync(Uint8Array.from(atob(document.getElementById('pdfRendererBundle').textContent), c => c.charCodeAt(0)));
        const url = path => URL.createObjectURL(new Blob([files[path]], { type: 'text/javascript' }));
        const apiUrl = url('legacy/build/pdf.min.mjs');
        const workerUrl = url('legacy/build/pdf.worker.min.mjs');
        const api = await import(apiUrl);
        api.GlobalWorkerOptions.workerSrc = workerUrl;
        const task = api.getDocument({ data: Uint8Array.from(atob(base64), c => c.charCodeAt(0)) });
        try {
          const document = await task.promise;
          const report = [];
          for (let number = 1; number <= document.numPages; number++) {
            const page = await document.getPage(number);
            const viewport = page.getViewport({ scale: 1 });
            const { width, height } = viewport;
            const items = (await page.getTextContent()).items;
            const text = items.map(item => item.str).join(' ');
            const labels = items.filter(item => /Rotated label|Nested text label/.test(item.str)).map(item => ({
              position: viewport.convertToViewportPoint(item.transform[4], item.transform[5]), width: item.width
            }));
            report.push({ number, width, height, text, labels });
          }
          return report;
        } finally {
          await task.destroy();
          URL.revokeObjectURL(apiUrl);
          URL.revokeObjectURL(workerUrl);
        }
      }, shared.bytes.toString('base64'));
      assert.deepEqual(pdf.map(({ width, height }) => [width, height]), [[612, 792], [560, 430], [300, 520]]);
      assert.ok(pdf.every(page => page.text.includes('Original searchable text')));
      assert.deepEqual(pdf.map(page => page.labels.length), [0, 2, 0]);
      assert.match(pdf[1].text, /Rotated label\s+Nested text label/);
      assert.doesNotMatch(pdf[1].text, /Outside the label frame/);
      const [styled, nested] = pdf[1].labels;
      assert.ok(styled.position[0] > 168 && styled.position[0] < 205 && styled.position[1] < 255,
        JSON.stringify(styled));
      assert.ok(styled.width > 265 && styled.width < 300, JSON.stringify(styled));
      assert.ok(nested.position[0] > 220 && nested.position[1] > 265, JSON.stringify(nested));

      await (await shareAction('HTML Document')).click();
      const dialog = preview.getByRole('dialog', { name: 'HTML Document preview' });
      await dialog.getByRole('heading', { name: 'Page Alignment Targets', exact: true }).waitFor();
      assert.equal(await dialog.getByRole('heading', { name: 'New map', exact: true }).count(), 0);
      await dialog.getByText('Ordinary note beside the PDF.', { exact: true }).waitFor();
      assert.doesNotMatch(await dialog.textContent(), /Rotated label|Nested text label|Outside the label frame|✓ Check/);
      const pixel = (pageNumber, width, height) => dialog.getByRole('img', { name: new RegExp('page ' + pageNumber + ' of 3$') })
        .evaluate((canvas, [w, h]) => Array.from(canvas.getContext('2d')
          .getImageData(Math.round(75 * canvas.width / w), Math.round(75 * canvas.height / h), 1, 1).data), [width, height]);
      const red = await pixel(1, 612, 792);
      assert.ok(red[0] > 200 && red[1] < 55 && red[2] < 55, red.join(','));
      const rasterLabel = await dialog.getByRole('img', { name: /page 1 of 3$/ }).evaluate(canvas => {
        const { width, height } = canvas;
        const pixels = canvas.getContext('2d').getImageData(
          Math.round(width * 0.62), Math.round(height * 0.32), Math.round(width * 0.2), Math.round(height * 0.08));
        return pixels.data.some((channel, i) => i % 4 === 0 && channel < 100 && pixels.data[i + 3] > 0);
      });
      assert.ok(rasterLabel, 'Label with an unsupported PDF font character should remain visible');
      await dialog.getByRole('button', { name: 'Next page' }).click();
      const blue = await pixel(2, 560, 430);
      assert.ok(blue[2] > 180 && blue[0] < 55 && blue[1] < 110, blue.join(','));
      const backgrounds = await dialog.getByRole('img', { name: /page 2 of 3$/ }).evaluate(canvas => {
        const x = Math.floor(canvas.width * 0.30), y = Math.floor(canvas.height * 0.43);
        const width = canvas.width - x;
        const pixels = canvas.getContext('2d').getImageData(x, y, width, canvas.height - y).data;
        let yellow = 0, green = 0, lightBlue = 0, styledText = 0, nestedInk = 0, clippedInk = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const [r, g, b] = pixels.subarray(i, i + 3);
          const pageY = (y + Math.floor(i / 4 / width)) / canvas.height;
          if (r > 230 && g > 220 && b > 140 && b < 190) yellow++;
          if (r < 40 && g > 90 && g < 160 && b < 40) green++;
          if (r > 140 && r < 195 && g > 190 && g < 240 && b > 235) lightBlue++;
          if (r > 165 && r < 220 && g < 60 && b > 35 && b < 100) styledText++;
          if (r > 155 && r < 210 && g < 55 && b > 130 && b < 185) {
            if (pageY > 0.86) clippedInk++;
            else nestedInk++;
          }
        }
        return { yellow, green, lightBlue, styledText, nestedInk, clippedInk };
      });
      assert.ok(backgrounds.yellow > 100 && backgrounds.green > 100 && backgrounds.lightBlue > 100
        && backgrounds.styledText > 100 && backgrounds.nestedInk > 100 && backgrounds.clippedInk === 0,
        JSON.stringify(backgrounds));
      await dialog.getByRole('button', { name: 'Next page' }).click();
      await dialog.getByRole('img', { name: /page 3 of 3$/ }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Next page' }).isDisabled(), true);
      const document = await download(dialog.getByRole('button', { name: 'Save HTML Document', exact: true }));
      await preview.evaluate(() => document.getElementById('tbBack').click());
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(preview.url(), MAP_URL);
      const markdown = await download(await shareAction('Markdown'));
      const latex = await download(await shareAction('LaTeX'));
      const tree = await download(await shareAction('Tree'));
      assert.equal(tree.name, 'mindmap-tree.txt');
      assert.match(tree.bytes.toString(), /Ordinary note beside the PDF\./);
      assert.doesNotMatch(tree.bytes.toString(), /Rotated label|Nested text label|Outside the label frame|✓ Check/);
      for (const [result, entry] of [[document, 'document.html'], [markdown, 'mindmap.md'], [latex, 'mindmap.tex']]) {
        assert.match(result.name, /\.zip$/);
        const archive = await preview.evaluate(({ encoded, entry }) => {
          const files = fflate.unzipSync(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
          const pdfPath = Object.keys(files).find(file => file.startsWith('attachments/') && file.endsWith('.pdf'));
          return { contents: fflate.strFromU8(files[entry]), pdfPath, pdf: Array.from(files[pdfPath]) };
        }, { encoded: result.bytes.toString('base64'), entry });
        assert.ok(archive.pdfPath && archive.contents.includes(archive.pdfPath));
        assert.ok(archive.contents.includes('Ordinary note beside the PDF.'));
        assert.doesNotMatch(archive.contents, /Rotated label|Nested text label|Outside the label frame|✓ Check/);
        assert.deepEqual(Buffer.from(archive.pdf), shared.bytes);
        if (entry === 'mindmap.tex') assert.ok(archive.contents.includes(`\\includepdf[pages=-]{${archive.pdfPath}}`));
      }
    } finally {
      await preview.close();
    }
  });

  test('HTML Document exports a regular note with its inline PDF', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, acceptDownloads: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const pdf = pdfFixture([[612, 792], [792, 612]], 'Inline PDF reference');
      await preview.evaluate(content => {
        const id = 'db785bfd-f430-4b61-916b-8466d67ae612';
        loadJsonData({ schemaVersion: 2, name: 'Reading notes', nodes: [
          { id: 7590, titleHtml: 'Reading notes', bodyType: 'richtext', rolledUp: false,
            bodyHtml: `<p>Before the PDF: <span data-attachment-id="${id}">Reference.pdf</span>.</p><p>After the PDF.</p>`,
            inlineAttachments: [{ id, name: 'Reference.pdf', mimeType: 'application/pdf', content }] }
        ] });
        selectAndPan(nodes[0]);
      }, pdf.toString('base64'));

      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
      await preview.locator('#shareMenu').getByRole('button', { name: 'HTML Document', exact: true }).click();
      const dialog = preview.getByRole('dialog', { name: 'HTML Document preview' });
      await dialog.getByRole('heading', { name: 'Reading notes' }).waitFor();
      await dialog.getByText('After the PDF.', { exact: true }).waitFor();
      const link = dialog.getByRole('link', { name: 'Reference.pdf', exact: true });
      assert.equal(await link.getAttribute('href'), '#document-attachment-1-1');
      await link.click();
      assert.equal(preview.url(), MAP_URL);
      await dialog.getByRole('img', { name: 'Reference.pdf, page 1 of 2' }).waitFor();
      await dialog.getByRole('button', { name: 'Next page', exact: true }).click();
      await dialog.getByRole('img', { name: 'Reference.pdf, page 2 of 2' }).waitFor();

      const [saved] = await Promise.all([preview.waitForEvent('download'),
        dialog.getByRole('button', { name: 'Save HTML Document', exact: true }).click()]);
      assert.match(saved.suggestedFilename(), /\.zip$/);
      const archive = await preview.evaluate(encoded => {
        const files = fflate.unzipSync(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
        const doc = new DOMParser().parseFromString(fflate.strFromU8(files['document.html']), 'text/html');
        const link = doc.querySelector('p a');
        const figure = doc.querySelector(link.getAttribute('href'));
        const path = figure.querySelector('object[type="application/pdf"]').getAttribute('data');
        return { title: doc.title, paragraphs: Array.from(doc.querySelectorAll('p'), p => p.textContent),
          link: link.textContent, path, fileLink: figure.querySelector('figcaption a').getAttribute('href'),
          bytes: Array.from(files[path]) };
      }, (await readFile(await saved.path())).toString('base64'));
      assert.equal(archive.title, 'Reading notes');
      assert.deepEqual(archive.paragraphs, ['Before the PDF: Reference.pdf.', 'After the PDF.']);
      assert.equal(archive.link, 'Reference.pdf');
      assert.equal(archive.fileLink, archive.path);
      assert.deepEqual(Buffer.from(archive.bytes), pdf);
      await preview.evaluate(() => document.getElementById('tbBack').click());
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await preview.evaluate(() => selected.text), 'Reading notes');
    } finally {
      await preview.close();
    }
  });

  test('document PDF preserves embedded PDF views and bookmarks full child documents', async () => {
    const preview = await browser.newPage({ viewport: { width: 940, height: 740 }, acceptDownloads: true });
    preview.setDefaultTimeout(15000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const reference = pdfFixture([[612, 792], [792, 612]], 'Reference page text',
        '1 0 0 rg 0 396 792 396 re f\n0 1 0 rg 0 0 792 396 re f\n');
      await preview.evaluate(content => {
        const attachment = { name: 'Reference.pdf', mimeType: 'application/pdf', content };
        const ink = '<svg class="body-ink" xmlns="http://www.w3.org/2000/svg" width="612" height="792">'
          + '<polyline points="20,70 360,70" stroke="#0000ff" stroke-width="22" fill="none"/>'
          + '<polyline points="20,550 360,550" stroke="#ff00ff" stroke-width="22" fill="none"/></svg>';
        loadJsonData({ schemaVersion: 2, name: 'Document branch', nodes: [
          { id: 7580, titleHtml: 'Review document', bodyType: 'document', bodyW: 590, bodyH: 250, rolledUp: false,
            bodyHtml: '<svg class="body-ink" width="586" height="250"><polyline points="30,15 170,15"'
              + ' stroke="#09abca" stroke-width="8" fill="none"/></svg>'
              + '<h2>Overview</h2><p>Review text before the references.</p><h3>Check placements</h3>'
              + '<p>More notes from the review.</p>'.repeat(6) + '<p>Next steps after the references.</p>' },
          { id: 7581, parentId: 7580, titleHtml: 'Embedded top', inBody: true, isNestedMapRoot: true,
            attachment, pdfInk: { 1: ink }, bodyW: 268, bodyH: 110, rolledUp: false, x: 20, y: 98,
            pdfPreview: { open: true, page: 1, offset: 0 } },
          { id: 7582, parentId: 7580, titleHtml: 'Embedded shadow', titleHidden: true, shadowSourceId: 7581,
            inBody: true, isNestedMapRoot: true, bodyW: 268, bodyH: 110, rolledUp: false, x: 140, y: 265,
            pdfPreview: { open: true, page: 1, offset: 0.61 } },
          { id: 7583, parentId: 7580, titleHtml: 'Complete reference', attachment },
          { id: 7584, parentId: 7583, titleHtml: 'Follow-up', bodyHtml: '<p>Follow-up text.</p>' }
        ] });
        selectAndPan(nodes[0]);
      }, reference.toString('base64'));
      await preview.waitForFunction(() => selected && !selected._justSelected
        && selected.el.querySelector('.body-content').scrollHeight > selected.el.querySelector('.body-content').clientHeight);
      const scroll = () => preview.evaluate(() => nodes[0].el.querySelector('.body-content').scrollTop);
      const before = await scroll();

      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
      await preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true }).click();
      const options = preview.getByRole('dialog', { name: 'Export PDF' });
      assert.equal(await options.getByRole('checkbox', { name: 'Include table of contents' }).isChecked(), true);
      const [download] = await Promise.all([preview.waitForEvent('download'),
        options.getByRole('button', { name: 'Save PDF', exact: true }).click()]);
      assert.equal(download.suggestedFilename(), 'Review document.pdf');
      assert.equal(await scroll(), before);
      assert.equal(preview.url(), MAP_URL);
      const report = await preview.evaluate(async encoded => {
        const files = fflate.unzipSync(Uint8Array.from(atob(document.getElementById('pdfRendererBundle').textContent), c => c.charCodeAt(0)));
        const url = path => URL.createObjectURL(new Blob([files[path]], { type: 'text/javascript' }));
        const apiUrl = url('legacy/build/pdf.min.mjs');
        const workerUrl = url('legacy/build/pdf.worker.min.mjs');
        const api = await import(apiUrl);
        api.GlobalWorkerOptions.workerSrc = workerUrl;
        const task = api.getDocument({ data: Uint8Array.from(atob(encoded), c => c.charCodeAt(0)) });
        try {
          const pdf = await task.promise;
          const bookmarks = async items => Promise.all(items.map(async item => ({
            title: item.title, page: (await pdf.getPageIndex(item.dest[0])) + 1, children: await bookmarks(item.items)
          })));
          const contents = await pdf.getPage(1);
          const entries = (await contents.getTextContent()).items.filter(item => item.str.trim())
            .map(item => ({ title: item.str, x: item.transform[4] }));
          const links = await Promise.all((await contents.getAnnotations()).filter(item => item.subtype === 'Link')
            .map(async item => ({ page: (await pdf.getPageIndex(item.dest[0])) + 1,
              x: item.rect[0], mode: item.dest[1].name, position: item.dest[2] })));
          const pages = [];
          for (let number = 1; number <= pdf.numPages; number++) {
            const page = await pdf.getPage(number);
            const viewport = page.getViewport({ scale: 1 });
            const runs = (await page.getTextContent()).items;
            const colors = {};
            const textY = {};
            if (number === 2) {
              const canvas = document.createElement('canvas');
              canvas.width = viewport.width;
              canvas.height = viewport.height;
              await page.render({ canvas, viewport }).promise;
              for (const run of runs.filter(item => item.str.trim())) {
                textY[run.str] = viewport.convertToViewportPoint(run.transform[4], run.transform[5])[1];
              }
              const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
              for (let i = 0; i < pixels.length; i += 4) {
                const [red, green, blue] = pixels.subarray(i, i + 3);
                let color;
                if (red > 225 && green < 30 && blue < 30) color = 'red';
                if (red < 30 && green > 225 && blue < 30) color = 'green';
                if (red < 30 && green < 30 && blue > 225) color = 'blue';
                if (red > 225 && green < 30 && blue > 225) color = 'magenta';
                if (red === 9 && green === 171 && blue === 202) color = 'noteInk';
                if (color) {
                  const x = i / 4 % canvas.width, y = Math.floor(i / 4 / canvas.width);
                  const area = colors[color] ??= { count: 0, left: x, top: y, bottom: y };
                  area.count++;
                  area.left = Math.min(area.left, x);
                  area.bottom = y;
                }
              }
            }
            pages.push({ size: [viewport.width, viewport.height], text: runs.map(run => run.str).join(' '), colors, textY });
          }
          return { pages, entries, links, outline: await bookmarks(await pdf.getOutline()) };
        } finally {
          await task.destroy();
          URL.revokeObjectURL(apiUrl);
          URL.revokeObjectURL(workerUrl);
        }
      }, (await readFile(await download.path())).toString('base64'));
      assert.deepEqual(report.outline, [{ title: 'Review document', page: 2, children: [
        { title: 'Overview', page: 2, children: [{ title: 'Check placements', page: 2, children: [] }] },
        { title: 'Complete reference', page: 3, children: [{ title: 'Follow-up', page: 5, children: [] }] }
      ] }]);
      assert.deepEqual(report.entries.map(entry => entry.title),
        ['Contents', 'Review document', '2', 'Overview', '2', 'Check placements', '2', 'Complete reference', '3', 'Follow-up', '5']);
      assert.deepEqual(report.links.map(link => link.page), [2, 2, 2, 3, 5]);
      assert.deepEqual(report.links.map(link => link.mode), ['Fit', 'FitH', 'FitH', 'Fit', 'Fit']);
      const [root, overview, subheading, child, grandchild] = report.links;
      assert.ok(root.x < overview.x && overview.x === child.x && child.x < grandchild.x && grandchild.x === subheading.x);
      assert.ok(overview.position > subheading.position);
      assert.match(report.pages[1].text, /^Review document\s+Overview\s+Review text before the references/);
      assert.match(report.pages[1].text, /Embedded top/);
      assert.doesNotMatch(report.pages[1].text, /Reference page text|Embedded shadow|Reference\.pdf/);
      assert.deepEqual(report.pages.slice(2, 4).map(page => page.size), [[612, 792], [792, 612]]);
      assert.ok(report.pages.slice(2, 4).every(page => page.text.includes('Reference page text')));
      assert.match(report.pages[4].text, /Follow-up text/);
      const { textY, colors: { red, green, blue, magenta, noteInk } } = report.pages[1];
      assert.ok([red, green, blue, magenta, noteInk].every(color => color?.count > 150),
        JSON.stringify(report.pages[1].colors));
      assert.ok(noteInk.bottom < red.top && red.bottom < green.top);
      assert.ok(blue.top >= red.top && blue.bottom <= red.bottom);
      assert.ok(magenta.top >= green.top && magenta.bottom <= green.bottom);
      assert.ok(Math.abs(green.left - red.left - 90) < 2, JSON.stringify({ red, green }));
      assert.ok(textY['Review text before the references.'] < red.top
        && textY['Next steps after the references.'] > green.bottom, JSON.stringify(report.pages[1]));
    } finally {
      await preview.close();
    }
  });

  test('PDF exports visible 3D previews and omits folded branches and embedded nodes', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 940, height: 740 }, acceptDownloads: true });
    preview.setDefaultTimeout(25000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const model = color => [{ id: 1, model: { solids: [{ id: 1, name: 'Solid', kind: 'box',
          size: [40, 32, 30], position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
          appearance: { material: 'matte', color } }] } }];
        loadJsonData({ schemaVersion: 9, nodes: [
          { id: 7595, titleHtml: 'Model notes', bodyType: 'document', bodyW: 470, bodyH: 280, rolledUp: false,
            bodyHtml: '<p>Before the model.</p>' },
          { id: 7596, parentId: 7595, titleHtml: 'Inline solid', bodyType: 'model3d', inBody: true, isNestedMapRoot: true,
            x: 155, y: 108, bodyW: 225, bodyH: 160, rolledUp: false, titleHidden: true, canvasModels: model('#d81916') },
          { id: 7597, parentId: 7595, titleHtml: 'Full child solid', bodyType: 'model3d',
            rolledUp: true, bodyW: 220, bodyH: 160, canvasModels: model('#1aba16') },
          { id: 7598, parentId: 7595, titleHtml: 'Folded branch', folded: true, bodyHtml: '<h2>Hidden heading</h2>' },
          { id: 7599, parentId: 7598, titleHtml: 'Hidden descendant', bodyHtml: '<p>Hidden text</p>' },
          { id: 7600, parentId: 7595, titleHtml: 'Folded model', bodyType: 'model3d', folded: true,
            inBody: true, isNestedMapRoot: true, x: 20, y: 110, bodyW: 220, bodyH: 160,
            rolledUp: false, canvasModels: model('#d814c6') }
        ] });
        selectAndPan(nodes[0]);
      });
      const options = preview.getByRole('dialog', { name: 'Export PDF' });
      await preview.evaluate(() => MindMap.sharePdf(nodes[0]));
      await options.getByRole('checkbox', { name: 'Include table of contents' }).check();
      const [download] = await Promise.all([preview.waitForEvent('download'),
        options.getByRole('button', { name: 'Save PDF', exact: true }).click()]);
      assert.equal(download.suggestedFilename(), 'Model notes.pdf');
      const report = await preview.evaluate(async encoded => {
        const bundle = document.getElementById('pdfRendererBundle').textContent;
        const files = fflate.unzipSync(Uint8Array.from(atob(bundle), c => c.charCodeAt(0)));
        const url = path => URL.createObjectURL(new Blob([files[path]], { type: 'text/javascript' }));
        const apiUrl = url('legacy/build/pdf.min.mjs'), workerUrl = url('legacy/build/pdf.worker.min.mjs');
        const api = await import(apiUrl);
        api.GlobalWorkerOptions.workerSrc = workerUrl;
        const task = api.getDocument({ data: Uint8Array.from(atob(encoded), c => c.charCodeAt(0)) });
        try {
          const pdf = await task.promise;
          const pages = [];
          for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            const text = (await page.getTextContent()).items.map(item => item.str).join(' ');
            const viewport = page.getViewport({ scale: 1 });
            const canvas = document.createElement('canvas');
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            await page.render({ canvas, viewport }).promise;
            const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
            const colors = { red: 0, green: 0, magenta: 0 };
            for (let offset = 0; offset < pixels.length; offset += 4) {
              const r = pixels[offset], g = pixels[offset + 1], b = pixels[offset + 2];
              if (r > 85 && r > 1.6 * Math.max(g, b)) colors.red++;
              if (g > 85 && g > 1.6 * Math.max(r, b)) colors.green++;
              if (r > 85 && b > 85 && Math.min(r, b) > 1.6 * g) colors.magenta++;
            }
            pages.push({ text, colors });
          }
          const [root] = await pdf.getOutline();
          return { pages, bookmarks: root.items.map(entry => entry.title) };
        } finally {
          await task.destroy();
          URL.revokeObjectURL(apiUrl);
          URL.revokeObjectURL(workerUrl);
        }
      }, (await readFile(await download.path())).toString('base64'));
      assert.deepEqual(report.bookmarks, ['Full child solid']);
      assert.equal(report.pages.length, 3);
      assert.match(report.pages[0].text, /Full child solid/);
      assert.match(report.pages[1].text, /Before the model/);
      assert.ok(report.pages[1].colors.red > 400, JSON.stringify(report.pages[1]));
      assert.ok(report.pages[2].colors.green > 400, JSON.stringify(report.pages[2]));
      assert.ok(report.pages.every(({ colors }) => colors.magenta === 0));
      assert.doesNotMatch(report.pages.map(page => page.text).join(' '), /Inline solid|Folded|Hidden|3D preview unavailable/);
    } finally {
      await preview.close();
    }
  });

  test('PDF respects hidden titles on the page and promotes visible headings and descendants', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 940, height: 740 }, acceptDownloads: true });
    preview.setDefaultTimeout(25000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 9, nodes: [
          { id: 7610, titleHtml: 'Map root' },
          { id: 7611, parentId: 7610, titleHtml: 'Hidden cover title', titleHidden: true,
            bodyType: 'document', bodyHtml: '<p>Cover body stays.</p>', rolledUp: false },
          { id: 7612, parentId: 7611, titleHtml: 'Hidden inline title', titleHidden: true,
            inBody: true, isNestedMapRoot: true, bodyHtml: '<p>Inline body stays.</p>', rolledUp: false },
          { id: 7613, parentId: 7611, titleHtml: 'Hidden branch title', titleHidden: true,
            bodyHtml: '<h2>Visible body heading</h2><p>Branch body stays.</p>' },
          { id: 7614, parentId: 7613, titleHtml: 'Visible leaf title', bodyHtml: '<p>Leaf body stays.</p>' }
        ] });
      });
      await preview.evaluate(() => MindMap.sharePdf(nodes.find(node => node.id === 7611)));
      const options = preview.getByRole('dialog', { name: 'Export PDF' });
      await options.getByRole('checkbox', { name: 'Include table of contents' }).check();
      const [download] = await Promise.all([preview.waitForEvent('download'),
        options.getByRole('button', { name: 'Save PDF', exact: true }).click()]);
      assert.equal(download.suggestedFilename(), 'Hidden cover title.pdf');
      const report = await preview.evaluate(async encoded => {
        const bundle = document.getElementById('pdfRendererBundle').textContent;
        const files = fflate.unzipSync(Uint8Array.from(atob(bundle), c => c.charCodeAt(0)));
        const url = path => URL.createObjectURL(new Blob([files[path]], { type: 'text/javascript' }));
        const apiUrl = url('legacy/build/pdf.min.mjs'), workerUrl = url('legacy/build/pdf.worker.min.mjs');
        const api = await import(apiUrl);
        api.GlobalWorkerOptions.workerSrc = workerUrl;
        const task = api.getDocument({ data: Uint8Array.from(atob(encoded), c => c.charCodeAt(0)) });
        try {
          const pdf = await task.promise;
          const pages = [];
          for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            pages.push((await page.getTextContent()).items.map(item => item.str).join(' '));
          }
          const bookmarks = await Promise.all((await pdf.getOutline()).map(async item => ({
            title: item.title, page: (await pdf.getPageIndex(item.dest[0])) + 1
          })));
          const title = (await pdf.getMetadata()).info.Title;
          const links = (await (await pdf.getPage(1)).getAnnotations()).filter(item => item.subtype === 'Link');
          return { pages, bookmarks, title, links: links.length };
        } finally {
          await task.destroy();
          URL.revokeObjectURL(apiUrl);
          URL.revokeObjectURL(workerUrl);
        }
      }, (await readFile(await download.path())).toString('base64'));
      assert.equal(report.title, 'MindNote document');
      assert.equal(report.links, 2);
      assert.deepEqual(report.bookmarks, [{ title: 'Visible body heading', page: 3 }, { title: 'Visible leaf title', page: 4 }]);
      assert.match(report.pages[0], /Contents.*Visible body heading.*Visible leaf title/);
      assert.match(report.pages[1], /Cover body stays\..*Inline body stays\./);
      assert.match(report.pages[2], /Visible body heading.*Branch body stays\./);
      assert.match(report.pages[3], /Visible leaf title.*Leaf body stays\./);
      assert.doesNotMatch(report.pages.join(' '), /Hidden (cover|inline|branch) title/);
    } finally {
      await preview.close();
    }
  });

  test('PDF contents are optional and remember the last export setting', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, acceptDownloads: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const openPdfExport = async () => {
        await preview.waitForFunction(() => selected && !selected._justSelected);
        await preview.locator('.node.selected > .titlebar > .dots').click();
        await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
        return preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true });
      };
      const load = bodyHtml => preview.evaluate(bodyHtml => {
        loadJsonData({ schemaVersion: 2, nodes: [{
          id: 7590, titleHtml: 'Project notes', bodyType: 'document', bodyHtml, rolledUp: false
        }] });
        selectAndPan(nodes[0]);
      }, bodyHtml);
      const save = async button => {
        const [download] = await Promise.all([preview.waitForEvent('download'), button.click()]);
        return preview.evaluate(async base64 => {
          const { PDFDocument, PDFName } = window.PDFLib;
          const pdf = await PDFDocument.load(Uint8Array.from(atob(base64), c => c.charCodeAt(0)));
          return { pages: pdf.getPageCount(), links: pdf.getPage(0).node.Annots()?.size() || 0,
            bookmarks: pdf.catalog.has(PDFName.of('Outlines')) };
        }, (await readFile(await download.path())).toString('base64'));
      };
      await load('<p>One unstructured note.</p>');
      assert.deepEqual(await save(await openPdfExport()), { pages: 1, links: 0, bookmarks: false });
      await load('<h2>Background</h2><p>Project details.</p><h3>Dates</h3><p>Planned milestones.</p>');
      const options = preview.getByRole('dialog', { name: 'Export PDF' });
      await (await openPdfExport()).click();
      const checkbox = options.getByRole('checkbox', { name: 'Include table of contents' });
      assert.equal(await checkbox.isChecked(), true);
      await checkbox.uncheck();
      await options.getByRole('button', { name: 'Cancel', exact: true }).click();
      await options.waitFor({ state: 'hidden' });
      await (await openPdfExport()).click();
      assert.equal(await checkbox.isChecked(), true);
      await checkbox.uncheck();
      assert.deepEqual(await save(options.getByRole('button', { name: 'Save PDF' })),
        { pages: 1, links: 0, bookmarks: true });

      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await load('<h2>Another document</h2><p>More details.</p><h3>References</h3>');
      await (await openPdfExport()).click();
      assert.equal(await checkbox.isChecked(), false);
      await checkbox.check();
      assert.deepEqual(await save(options.getByRole('button', { name: 'Save PDF' })),
        { pages: 2, links: 3, bookmarks: true });

      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await load('<h2>Next document</h2><p>More notes.</p>');
      await (await openPdfExport()).click();
      assert.equal(await checkbox.isChecked(), true);
    } finally {
      await preview.close();
    }
  });

  test('Android stages the annotated PDF and document PDF for file sharing', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 720 } });
    try {
      await preview.route(MAP_URL, async route => {
        const html = (await readFile(fileURLToPath(MAP_URL), 'utf8'))
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:save-image-export/${owner.id}`;', "window.exportCommand = ['save', owner.id];")
          .replace('location.href = `mindnote:share-file/${owner.id}`;', "window.exportCommand = ['share', owner.id];");
        await route.fulfill({ body: html, contentType: 'text/html' });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(content => {
        MindMap.enableNativeMapLibrary(null, null, true, true, true);
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7580, titleHtml: 'Android PDF export', rolledUp: false, bodyW: 360, bodyH: 250,
            attachment: { name: 'Targets.pdf', mimeType: 'application/pdf', content },
            pdfInk: { 1: '<svg class="body-ink" width="612" height="792"><line x1="40" y1="75" x2="125" y2="75" stroke="red" stroke-width="7"/></svg>' } }
        ] });
        select(nodes[0]); panToNodeInstant(nodes[0]);
      }, pdfFixture([[612, 792]]).toString('base64'));
      const read = async action => {
        await preview.waitForFunction(expected => window.exportCommand?.[0] === expected, action);
        return preview.evaluate(() => {
          const metadata = MindMap.prepareNativeImageExport(window.exportCommand[1]);
          const content = MindMap.readNativeExportChunk(0);
          MindMap.clearNativeExport();
          return { metadata, content };
        });
      };
      await preview.getByRole('button', { name: 'Attachment actions', exact: true }).click();
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Save attachment with annotations', exact: true }).click();
      const saved = await read('save');
      assert.equal(saved.metadata.mimeType, 'application/pdf');
      assert.equal(Buffer.from(saved.content, 'base64').subarray(0, 4).toString(), '%PDF');
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
      await preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true }).click();
      assert.deepEqual(await read('share'), saved);
      assert.equal(preview.url(), MAP_URL);

      await preview.evaluate(() => {
        window.exportCommand = null;
        loadJsonData({ schemaVersion: 2, nodes: [{
          id: 7590, titleHtml: 'Review note', bodyType: 'document', bodyHtml: '<h2>Native PDF share</h2>', rolledUp: false
        }] });
        selectAndPan(nodes[0]);
      });
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share', exact: true }).click();
      await preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true }).click();
      await preview.getByRole('dialog', { name: 'Export PDF' }).getByRole('button', { name: 'Share PDF', exact: true }).click();
      const document = await read('share');
      assert.equal(document.metadata.mimeType, 'application/pdf');
      assert.equal(document.metadata.filename, 'Review note.pdf');
      assert.equal(Buffer.from(document.content, 'base64').subarray(0, 4).toString(), '%PDF');
      assert.equal(preview.url(), MAP_URL);
    } finally {
      await preview.close();
    }
  });

  test('annotated image node exports a composed PDF and keeps the original image intact', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, acceptDownloads: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const original = await preview.evaluate(() => {
        const img = document.createElement('canvas');
        img.width = 400;
        img.height = 240;
        const ctx = img.getContext('2d');
        ctx.fillStyle = '#1b66ac';
        ctx.fillRect(0, 0, img.width, img.height);
        const bytes = img.toDataURL().split(',')[1];
        loadJsonData({ schemaVersion: 2, name: 'Image with ink', nodes: [
          { id: 7581, titleHtml: 'Diagram', rolledUp: false, bodyW: 380, bodyH: 230,
            attachment: { name: 'Diagram.png', mimeType: 'image/png', content: bytes } },
          { id: 7582, parentId: 7581, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p><span style="color: #bd1338; font-size: 20px; font-family: serif">Image label</span></p>',
            bodyW: 132, bodyH: 58, rolledUp: false, inBody: true, isNestedMapRoot: true,
            background: { type: 'both', color: '#fff4a3', pattern: 'repeating-linear-gradient(0deg, transparent 0px, transparent 8px, #008000 8px, #008000 10px)' },
            attachmentAnchor: { page: 0, x: 0.56, y: 0.6 } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        return bytes;
      });
      await beginAttachmentPen(preview);
      const area = await preview.locator('#inkOverlay').boundingBox();
      await preview.evaluate(() => { window._color = '#ff0000'; window._width = 10; });
      await preview.mouse.move(area.x + 70, area.y + 70);
      await preview.mouse.down();
      await preview.mouse.move(area.x + 190, area.y + 100, { steps: 8 });
      await preview.mouse.up();
      await preview.locator('#imageInkDone').click();
      await preview.locator('.image-page > .attachment-ink polyline').waitFor({ state: 'attached' });
      const reopened = await preview.evaluate(() => {
        loadJsonData(JSON.parse(MindMap.prepareJmmSave().content));
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        return { ink: nodes[0].bodyHtml, original: nodes[0].attachment.content };
      });
      assert.match(reopened.ink, /<polyline/);
      assert.equal(reopened.original, original);
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Share' }).click();
      const download = preview.waitForEvent('download');
      await preview.locator('#shareMenu').getByRole('button', { name: 'PDF', exact: true }).click();
      const result = await download;
      assert.equal(result.suggestedFilename(), 'Diagram.pdf');
      const pdf = require('node:fs').readFileSync(await result.path());
      assert.match(pdf.subarray(0, 8).toString(), /%PDF-1\.4/);
      const jpegStart = pdf.indexOf(Buffer.from([255, 216, 255]));
      const jpegEnd = pdf.indexOf(Buffer.from([255, 217]), jpegStart);
      assert.ok(jpegStart > 0 && jpegEnd > jpegStart, 'PDF should contain a JPEG of the image and ink');
      const inkColors = (format, bytes) => preview.evaluate(async ({ format, encoded }) => {
        const image = new Image();
        image.src = 'data:image/' + format + ';base64,' + encoded;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const bytes = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let red = 0, blue = 0, label = 0, yellow = 0, green = 0;
        for (let i = 0; i < bytes.length; i += 4) {
          if (bytes[i] > 180 && bytes[i + 1] < 75 && bytes[i + 2] < 75) red++;
          if (bytes[i + 2] > 120 && bytes[i] < 90) blue++;
          const x = (i / 4) % canvas.width, y = Math.floor(i / 4 / canvas.width);
          if (x > canvas.width * 0.56 && y > canvas.height * 0.6) {
            const [r, g, b] = bytes.subarray(i, i + 3);
            if (r > 155 && r < 230 && g < 75 && b > 28 && b < 110) label++;
            if (r > 220 && g > 200 && b > 110 && b < 200) yellow++;
            if (r < 185 && g > 75 && g < 190 && b < 140) green++;
          }
        }
        return { red, blue, label, yellow, green };
      }, { format, encoded: bytes.toString('base64') });
      const colors = await inkColors('jpeg', pdf.subarray(jpegStart, jpegEnd + 2));
      assert.ok(colors.red > 30 && colors.blue > 1000 && colors.label > 5, JSON.stringify(colors));
      assert.ok(colors.yellow > 30 && colors.green > 10, JSON.stringify(colors));
      await preview.getByRole('button', { name: 'Attachment actions', exact: true }).click();
      const [annotated] = await Promise.all([preview.waitForEvent('download'),
        preview.locator('#attachmentMenu').getByRole('button', { name: 'Save attachment with annotations', exact: true }).click()]);
      assert.equal(annotated.suggestedFilename(), 'Diagram (annotated).png');
      const png = await inkColors('png', await readFile(await annotated.path()));
      assert.ok(png.red > 30 && png.blue > 1000 && png.label > 5, JSON.stringify(png));
      assert.ok(png.yellow > 30 && png.green > 10, JSON.stringify(png));
    } finally {
      await preview.close();
    }
  });

  test('pen strokes drawn at different image zoom levels keep the same width', async () => {
    const preview = await browser.newPage({ viewport: { width: 430, height: 760 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const image = document.createElement('canvas');
        image.width = 320;
        image.height = 640;
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7950, titleHtml: 'Image ink widths', bodyW: 320, bodyH: 260, rolledUp: false,
            attachment: { name: 'Ink.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] } }
        ] });
        selectAndPan(nodes[0]);
        MindMap.setTool('pen');
        MindMap.setWidth(4);
      });
      await beginAttachmentPen(preview);
      const overlay = preview.locator('.image-page > #inkOverlay');
      await overlay.waitFor();
      const draw = async y => {
        const box = await overlay.boundingBox();
        await preview.mouse.move(box.x + 40, box.y + y);
        await preview.mouse.down();
        await preview.mouse.move(box.x + 115, box.y + y, { steps: 5 });
        await preview.mouse.up();
      };
      const scale = () => preview.evaluate(() => inkOverlay.canvasTransform[0]);
      await draw(55);
      const before = await scale();
      const box = await overlay.boundingBox();
      const fingers = gap => [-gap, gap].map((dx, id) => ({
        x: box.x + box.width / 2 + dx, y: box.y + box.height / 2, id
      }));
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(35) });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(70) });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.ok(Math.abs((await scale()) / before - 2) < 0.03, 'Both strokes should render at the new zoom');
      await draw(135);
      assert.deepEqual(await preview.evaluate(() => inkOverlay.strokes.map(stroke => stroke.width)), [4, 4]);
      await preview.locator('#imageInkDone').tap();

      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      const ink = preview.locator('.image-page > svg.attachment-ink');
      await ink.waitFor();
      const strokes = ink.locator('polyline');
      await strokes.nth(1).waitFor({ state: 'attached' });
      assert.deepEqual(await strokes.evaluateAll(elements => elements.map(element => element.getAttribute('stroke-width'))),
        ['4', '4']);
    } finally {
      await preview.close();
    }
  });

  test('attached image preview scrolls and preserves image-anchored ink across crop and reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 480, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const original = await preview.evaluate(() => {
        const image = document.createElement('canvas');
        image.width = 320;
        image.height = 1500;
        const paint = image.getContext('2d');
        paint.fillStyle = '#b9ddff';
        paint.fillRect(0, 0, image.width, image.height);
        const bytes = image.toDataURL().split(',')[1];
        loadJsonData({ schemaVersion: 2, name: 'Tall image', nodes: [
          { id: 7583, titleHtml: 'Tall image', rolledUp: false, bodyW: 320, bodyH: 300,
            attachment: { name: 'Tall.png', mimeType: 'image/png', content: bytes } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        return bytes;
      });
      await preview.waitForFunction(() => MindMap.imageAnnotationSurface(nodes[0]));
      const scroller = preview.locator('.image-scroll');
      const box = await scroller.boundingBox();
      const point = { x: box.x + 125, y: box.y + 235 };
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      for (let i = 1; i <= 8; i++) await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: point.x, y: point.y - i * 23 }]
      });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.waitForFunction(() => document.querySelector('.image-scroll').scrollTop > 100);

      await beginAttachmentPen(preview);
      const overlay = preview.locator('.image-page > #inkOverlay');
      await overlay.waitFor();
      const area = await overlay.boundingBox();
      assert.ok(await overlay.locator('canvas').first().evaluate(canvas => canvas.height) <= box.height + 1);
      await preview.mouse.move(area.x + 90, area.y + 80);
      await preview.mouse.down();
      await preview.mouse.move(area.x + 140, area.y + 110, { steps: 7 });
      await preview.mouse.up();
      await preview.locator('#imageInkDone').tap();
      const ink = preview.locator('.image-page > .attachment-ink');
      const points = await ink.locator('polyline').getAttribute('points');
      assert.ok(Number(points.split(' ')[0].split(',')[1]) > 100, 'Ink starts within the scrolled image');

      const beforeRoll = await scroller.evaluate(el => new Promise(resolve => {
        let previous = el.scrollTop, stableFrames = 0;
        const measure = () => {
          const top = el.scrollTop;
          stableFrames = top === previous ? stableFrames + 1 : 0;
          previous = top;
          if (stableFrames >= 8) resolve(top);
          else requestAnimationFrame(measure);
        };
        requestAnimationFrame(measure);
      }));
      const roll = preview.locator('.node.selected > .titlebar > .rollup');
      await roll.tap();
      await preview.locator('.node.selected.rolled').waitFor();
      await roll.tap();
      await preview.waitForFunction(target => Math.abs(document.querySelector('.image-scroll').scrollTop - target) < 3, beforeRoll);
      assert.equal(await ink.locator('polyline').getAttribute('points'), points);

      await preview.locator('.attachment-more').tap();
      await preview.getByRole('button', { name: 'Crop image', exact: true }).tap();
      const crop = preview.getByRole('dialog', { name: 'Crop image' });
      await crop.getByRole('button', { name: 'Crop top left' }).press('Shift+ArrowRight');
      await crop.getByRole('button', { name: 'Apply crop' }).tap();
      await preview.locator('.attachment-crop-view').waitFor();
      assert.equal(await ink.locator('polyline').getAttribute('points'), points);
      assert.equal(Number((await ink.getAttribute('viewBox')).split(' ')[0]), 16);

      await preview.getByRole('button', { name: 'Maximize', exact: true }).tap();
      await preview.locator('#maxOverlay .image-page').waitFor();
      assert.equal(await ink.locator('polyline').getAttribute('points'), points);
      await preview.locator('#tbBack').tap();
      await preview.waitForFunction(() => !editorMaximized);

      const archive = await preview.evaluate(() => {
        const data = MindMap.prepareJmmSave().content;
        const node = JSON.parse(data).nodes[0];
        loadJsonData(JSON.parse(data));
        return node;
      });
      assert.equal(archive.attachment.content, original);
      assert.equal(Object.hasOwn(archive, 'imageScroll'), false);
      assert.equal(await ink.locator('polyline').getAttribute('points'), points);
    } finally {
      await preview.close();
    }
  });

  test('PDF attachment preview receives the first page from the Android bridge', async () => {
    const preview = await browser.newPage({ viewport: { width: 880, height: 610 }, hasTouch: true });
    try {
      await preview.route(MAP_URL, async route => {
        const response = await route.fetch();
        const html = (await response.text())
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:preview-pdf/${node.id}/${request}`;', 'window.pdfPreview = [node.id, request];');
        await route.fulfill({ response, body: html });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'PDF preview', nodes: [
          { id: 7582, titleHtml: 'Brief', rolledUp: false, bodyW: 310, bodyH: 230,
            attachment: { name: 'Brief.pdf', mimeType: 'application/pdf', content: btoa('%PDF-1.4\\n%%EOF') } }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      await preview.getByRole('button', { name: 'View PDF' }).tap();
      await preview.getByRole('button', { name: 'Preview first page' }).tap();
      await preview.waitForFunction(() => window.pdfPreview);
      await preview.evaluate(() => {
        const [node, request] = window.pdfPreview;
        if (MindMap.prepareNativeAttachment(node).mimeType !== 'application/pdf') throw Error('Preview requires original PDF bytes');
        const thumbnail = document.createElement('canvas').toDataURL('image/jpeg').split(',')[1];
        MindMap.finishPdfPreview(request, thumbnail);
      });
      await preview.getByRole('img', { name: 'Brief.pdf, first page' }).waitFor();
    } finally {
      await preview.close();
    }
  });

  test('edge labels, markers and manual routes survive touch editing, reflow and JMM reopen', async () => {
    const preview = await browser.newPage({ viewport: { width: 950, height: 650 }, isMobile: true, hasTouch: true });
    const errors = [];
    preview.on('pageerror', error => errors.push(error.message));
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Styled edges', nodes: [
          { id: 7550, titleHtml: 'Source', x: 300, y: 390 },
          { id: 7551, titleHtml: 'Destination', parentId: 7550, x: 640, y: 552, side: 'right' },
          { id: 7552, titleHtml: 'Routing obstacle', x: 510, y: 462 }
        ] });
        restoreJmmViewport({zoom: 1, originX: 0, originY: 0, centerX: 520, centerY: 465});
      });
      const edge = preview.locator('[data-edge-key="tree-7550-7551"]');
      const hit = edge.locator('.edge-hit');
      const pointAt = fraction => hit.evaluate((path, portion) => {
        const local = path.getPointAtLength(path.getTotalLength() * portion);
        const point = new DOMPoint(local.x, local.y).matrixTransform(path.getScreenCTM());
        return { x: point.x, y: point.y };
      }, fraction);
      const startRoute = await hit.getAttribute('d');
      assert.ok(startRoute.includes('L'), startRoute);
      const tap = await hit.evaluate(path => {
        const length = path.getTotalLength();
        for (const fraction of [.5, .4, .6, .3, .7]) {
          const local = path.getPointAtLength(length * fraction);
          const point = new DOMPoint(local.x, local.y).matrixTransform(path.getScreenCTM());
          if (document.elementFromPoint(point.x, point.y) === path) return { x: point.x, y: point.y };
        }
        return null;
      });
      assert.ok(tap, 'The routed edge has an unobstructed touch target');
      await preview.touchscreen.tap(tap.x, tap.y);
      await preview.locator('#edgeMenu').getByRole('button', { name: 'Label and style' }).tap();
      const style = preview.getByRole('dialog', { name: 'Edge label and style' });
      await style.getByLabel('Label', { exact: true }).fill('depends on');
      await style.getByLabel('Line width').fill('6');
      await style.getByRole('button', { name: 'Line color' }).tap();
      const colors = preview.locator('#colorPickerMenu');
      assert.equal(await colors.locator('[aria-pressed="true"]').count(), 1);
      await colors.locator('[data-color="#8e24aa"]').tap();
      await style.getByLabel('Stroke pattern').selectOption('dash-dot');
      await style.getByLabel('Taper').selectOption('to-end');
      await style.getByLabel('Routing').selectOption('spline');
      await style.getByLabel('Start marker', { exact: true }).selectOption('open-circle');
      await style.getByLabel('Start marker size').fill('16');
      await style.getByLabel('End marker', { exact: true }).selectOption('open-triangle');
      await style.getByLabel('End marker size').fill('19');
      await style.getByRole('button', { name: 'Apply' }).tap();
      assert.equal(await edge.locator('.edge-label').textContent(), 'depends on');
      const originalPoint = await edge.locator('.edge-route-point').boundingBox();
      await preview.mouse.move(originalPoint.x + originalPoint.width / 2, originalPoint.y + originalPoint.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(originalPoint.x + originalPoint.width / 2 + 15, originalPoint.y - 57, { steps: 7 });
      await preview.mouse.up();
      const curved = await hit.getAttribute('d');
      assert.notEqual(curved, startRoute);
      const newPoint = await pointAt(.23);
      await preview.mouse.click(newPoint.x, newPoint.y, { button: 'right' });
      await preview.getByRole('button', { name: 'Add route point' }).click();
      assert.equal(await edge.locator('.edge-route-point').count(), 2);
      const handle = await edge.locator('.edge-route-point').first().boundingBox();
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{x: handle.x + handle.width / 2, y: handle.y + handle.height / 2}] });
      await preview.getByRole('button', { name: 'Remove route point' }).waitFor({ timeout: 2500 });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await preview.getByRole('button', { name: 'Remove route point' }).tap();
      assert.equal(await edge.locator('.edge-route-point').count(), 1);
      const saved = await preview.evaluate(() => {
        const before = nodes[1].parentEdge;
        nodes[1].x += 70;
        setNodePos(nodes[1]);
        drawEdges();
        const map = JSON.parse(MindMap.prepareJmmSave().content);
        loadJsonData(map);
        return { before, reopened: nodes[1].parentEdge };
      });
      assert.notEqual(await hit.getAttribute('d'), curved);
      assert.equal(saved.reopened.label, saved.before.label);
      assert.equal(saved.reopened.endMarkerSize, 19);
      assert.equal(saved.reopened.startMarker, 'open-circle');
      assert.equal(saved.reopened.color, '#8e24aa');
      assert.equal(saved.reopened.pattern, 'dash-dot');
      assert.deepEqual(saved.reopened.points, saved.before.points);
      assert.deepEqual(errors, []);
    } finally {
      await preview.close();
    }
  });

  test('links between Canvas nodes stay visible over the background after reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(7000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Canvas links', nodes: [
          { id: 7250, titleHtml: 'Canvas links', bodyType: 'canvas', rolledUp: false, bodyW: 480, bodyH: 240,
            background: { type: 'color', color: '#e3f2fd' } },
          { id: 7251, titleHtml: 'Source', parentId: 7250, inBody: true, isNestedMapRoot: true, x: 30, y: 70 },
          { id: 7252, titleHtml: 'Destination', parentId: 7250, inBody: true, isNestedMapRoot: true, x: 290, y: 70 }
        ] });
        panToNodeInstant(nodes[0]);
      });
      await preview.getByText('Source', { exact: true }).tap();
      await preview.waitForFunction(() => selected?.id === 7251 && !selected._justSelected);
      await preview.locator('.body-canvas > .node.selected > .titlebar > .dots').tap();
      await preview.getByRole('button', { name: 'Link to another node' }).tap();
      await preview.getByText('Destination', { exact: true }).tap();
      assert.equal(await preview.locator('#crossEdgeToast').textContent(), 'Linked!');

      const edgeSelector = '.canvas-viewport > .body-canvas > .body-edges [data-edge-key="cross-7251-7252"]';
      const edge = preview.locator(edgeSelector);
      const visibleEdgePoint = async () => {
        assert.equal(await preview.locator('.canvas-viewport').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(227, 242, 253)');
        assert.equal(await edge.count(), 1, 'The link is drawn in its own Canvas');
        assert.equal(await edge.locator('path[data-cross-from]').getAttribute('stroke'), '#9C27B0');
        const point = await preview.waitForFunction(selector => {
          const path = document.querySelector(`${selector} .edge-hit`);
          if (!path?.getScreenCTM()) return null;
          const middle = path.getPointAtLength(path.getTotalLength() / 2);
          const { x, y } = new DOMPoint(middle.x, middle.y).matrixTransform(path.getScreenCTM());
          return document.elementFromPoint(x, y) === path ? { x, y } : null;
        }, edgeSelector);
        return point.jsonValue();
      };
      const point = await visibleEdgePoint();
      await preview.touchscreen.tap(point.x, point.y);
      await preview.locator('#edgeMenu').getByRole('button', { name: 'Label and style' }).waitFor();
      await preview.evaluate(() => select(nodes[0]));
      await preview.locator('#tbMax').tap();
      await visibleEdgePoint();
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });

      const download = await downloadMapArchive(preview);
      const bytes = await readFile(await download.path());
      await preview.reload();
      const picker = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').tap();
      await preview.getByRole('button', { name: 'Import JMM' }).tap();
      await (await picker).setFiles({ name: 'Canvas links.jmm', mimeType: 'application/zip', buffer: bytes });
      await preview.getByText('Destination', { exact: true }).waitFor();
      await visibleEdgePoint();
    } finally {
      await preview.close();
    }
  });

  test('Maximize opens nested nodes and Back and Escape return one view at a time', async () => {
    const preview = await browser.newPage({ viewport: { width: 540, height: 800 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        window.viewAnimations = [];
        const animate = Element.prototype.animate;
        Element.prototype.animate = function(keyframes, options) {
          const animation = animate.call(this, keyframes, options);
          if (this.classList.contains('full-screen-motion-frame')) {
            window.viewAnimations.push(animation);
            if (window.viewAnimations.length === 1) animation.pause();
          }
          return animation;
        };
        loadJsonData({ schemaVersion: 2, name: 'Nested views', nodes: [
          { id: 7290, titleHtml: 'Outer Canvas', bodyType: 'canvas', rolledUp: false, bodyW: 415, bodyH: 320 },
          { id: 7291, titleHtml: 'Inner Canvas', parentId: 7290, inBody: true, isNestedMapRoot: true,
            bodyType: 'canvas', rolledUp: false, bodyW: 260, bodyH: 190, x: 40, y: 45 },
          { id: 7292, titleHtml: 'Nested note', parentId: 7291, inBody: true, isNestedMapRoot: true,
            bodyHtml: '<p>Note body</p>', rolledUp: false, bodyW: 170, bodyH: 85, x: 30, y: 35 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const button = preview.locator('#tbMax');
      const back = preview.locator('#tbBack');
      const overlay = preview.locator('#maxOverlay');
      const active = () => preview.evaluate(() => editorSaved?.node.id);
      const labels = () => preview.locator('#breadcrumbBar button').allTextContents();
      const geometry = () => preview.evaluate(() => nodes.slice(1).map(node => [node.x, node.y, node.bodyW, node.bodyH]));
      const initialGeometry = await geometry();

      await button.tap();
      assert.equal(await active(), 7290);
      assert.equal(await button.isVisible(), false);
      const opening = await preview.evaluate(() => {
        const animation = window.viewAnimations[0];
        const frame = animation.effect.target;
        const measure = time => {
          animation.currentTime = time;
          return frame.getBoundingClientRect().width;
        };
        const start = measure(0);
        const middle = measure(150);
        const end = measure(300);
        const title = nodes[1].el.querySelector('.title');
        const rect = title.getBoundingClientRect();
        const keepsHitTarget = title.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        animation.finish();
        return { start, middle, end, keepsHitTarget };
      });
      assert.ok(opening.start < opening.middle && opening.middle < opening.end);
      assert.equal(opening.keepsHitTarget, true);
      await overlay.getByText('Inner Canvas', { exact: true }).tap();
      assert.equal(await button.getAttribute('title'), 'Maximize');
      await button.tap();
      assert.equal(await active(), 7291);
      assert.deepEqual(await labels(), ['Outer Canvas', 'Inner Canvas']);
      await overlay.getByText('Nested note', { exact: true }).tap();
      await button.tap();
      assert.equal(await active(), 7292);
      assert.deepEqual(await labels(), ['Outer Canvas', 'Inner Canvas', 'Nested note']);

      await overlay.getByText('Note body', { exact: true }).dblclick();
      await overlay.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await preview.keyboard.press('Escape');
      assert.equal(await active(), 7291);
      assert.deepEqual(await labels(), ['Outer Canvas', 'Inner Canvas']);
      await back.tap();
      assert.equal(await active(), 7290);
      await overlay.getByText('Inner Canvas', { exact: true }).waitFor();
      // Android system Back invokes the toolbar's click handler directly.
      await back.evaluate(button => button.click());
      await overlay.waitFor({ state: 'hidden' });
      assert.equal(await active(), undefined);
      assert.deepEqual(await geometry(), initialGeometry);
      assert.deepEqual(await preview.evaluate(() => nodes.slice(1).map(node => node.el.closest('.body-canvas').parentElement.parentElement === node.parent.el)), [true, true]);
      const transitions = () => preview.evaluate(() => window.viewAnimations.map(animation => {
        const [start, end] = animation.effect.getKeyframes();
        return parseFloat(end.width) - parseFloat(start.width);
      }));
      assert.deepEqual((await transitions()).map(Math.sign), [1, 1, 1, -1, -1, -1]);
      await preview.emulateMedia({ reducedMotion: 'reduce' });
      await preview.evaluate(() => select(nodes[0]));
      await button.tap();
      assert.equal(await active(), 7290);
      await back.tap();
      assert.equal((await transitions()).length, 6);
    } finally {
      await preview.close();
    }
  });

  test('returning from a newly unrolled nested note preserves the main map layout', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 820 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Map layout', nodes: [
          { id: 7280, titleHtml: 'Map root', x: 280, y: 375 },
          { id: 7281, titleHtml: 'Left board', parentId: 7280, type: 'board', x: 60, y: 295, side: 'left',
            boardW: 200, boardH: 145, cloud: { board: true, fill: '#e3f2fd' } },
          { id: 7282, titleHtml: 'Right note', parentId: 7280, x: 460, y: 340, side: 'right',
            cloud: { shape: 'rect', fill: '#e8f5e9' } }
        ] });
        panToNodeInstant(nodes[0]);
      });
      const touch = await preview.context().newCDPSession(preview);
      const create = async (spot, label) => {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [spot] });
        const option = preview.locator('.type-menu').getByRole('button', { name: label, exact: true });
        await option.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await option.tap();
      };
      const unroll = async () => {
        await preview.waitForFunction(() => selected && !selected._justSelected);
        await preview.locator('.node.selected > .titlebar > .rollup').tap();
        await preview.evaluate(() => Promise.allSettled(selected.el.getAnimations({ subtree: true }).map(animation => animation.finished)));
        await preview.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      };
      const state = () => preview.evaluate(() => ({
        nodes: nodes.filter(node => !node._inBody).map(node => [node.id, node.x, node.y, node.bodyW, node.bodyH,
          node.el.offsetWidth, node.el.offsetHeight, node.boardW, node.boardH, node._frameX]),
        edges: [...document.querySelectorAll('#edges .edge-hit')].map(path => path.getAttribute('d')),
        clouds: [...document.querySelectorAll('#clouds > path')].map(path => path.getAttribute('d')),
        viewport: readJmmViewport()
      }));

      await create({ x: 120, y: 160 }, 'Canvas');
      await unroll();
      const before = await state();
      assert.equal(before.edges.length, 2);
      assert.equal(before.clouds.length, 2);
      await preview.locator('#tbMax').tap();
      const bounds = await preview.locator('#maxOverlay.open .canvas-viewport').boundingBox();
      await create({ x: bounds.x + 120, y: bounds.y + 125 }, 'Node');
      await unroll();
      await preview.locator('#tbMax').tap();
      await preview.waitForFunction(() => editorSaved?.previous);
      await preview.locator('#tbBack').tap();
      await preview.waitForFunction(() => editorSaved && !editorSaved.previous);
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      assert.deepEqual(await state(), before);
      assert.equal(await preview.evaluate(() => selected.el.closest('.body-canvas').parentElement.parentElement === selected.parent.el), true);
    } finally {
      await preview.close();
    }
  });

  test('a body tap focuses the body without typing into its title', async () => {
    const preview = await browser.newPage({ viewport: { width: 960, height: 768 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 2, nodes: [{
        id: 7305, titleHtml: 'Title stays put', bodyHtml: '<p>Some text</p>', bodyW: 380, bodyH: 210, rolledUp: false
      }] }));
      const node = preview.locator('.node').filter({ hasText: 'Title stays put' });
      await node.locator('.body-content').click();
      assert.equal(await node.getAttribute('data-focus-part'), 'body');
      await preview.locator('#tbBodyEdit').waitFor();
      assert.equal(await preview.locator('#editBar').isVisible(), false);
      await preview.keyboard.press('x');
      assert.equal(await preview.evaluate(() => !!tiptapEditor), false);
      await node.locator('.title').click();
      assert.equal(await node.getAttribute('data-focus-part'), 'title');
      await preview.keyboard.press('x');
      await node.locator('.title .ProseMirror[contenteditable="true"]').waitFor();
    } finally {
      await preview.close();
    }
  });

  test('direct double-taps edit canvas and PDF bodies without leaving full-screen', async () => {
    const preview = await browser.newPage({ viewport: { width: 420, height: 860 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const content = pdfFixture([[612, 792]]).toString('base64');
      for (const bodyType of ['canvas', 'attachment']) {
        await preview.evaluate(({ bodyType, content }) => {
          loadJsonData({ schemaVersion: 2, nodes: [{
            id: 7306, titleHtml: 'Current body', bodyType, bodyW: 340, bodyH: 300, rolledUp: false,
            ...(bodyType === 'attachment' ? { attachment: { name: 'Reference.pdf', mimeType: 'application/pdf', content },
              pdfPreview: { open: true, page: 1, offset: 0 } } : {})
          }] });
          setMaximized(true, nodes[0]);
          select(null);
        }, { bodyType, content });
        const overlay = preview.locator('#maxOverlay.open');
        await preview.locator('.full-screen-motion').waitFor({ state: 'detached' });
        if (bodyType === 'attachment') await overlay.locator('.pdf-page-image').first().waitFor();
        const area = await overlay.locator('.maximized > .body > .body-content').boundingBox();
        const x = area.x + 70, y = area.y + 140;
        await preview.touchscreen.tap(x, y);
        assert.equal(await preview.evaluate(() => pointerAnnotation), null);
        await preview.touchscreen.tap(x, y);
        await preview.waitForFunction(() => pointerAnnotation?.owner?.id === 7306);
        assert.equal(await preview.evaluate(() => editorSaved?.node.id), 7306);
        await preview.locator('#tbPen').tap();
        await preview.locator('#inkOverlay').waitFor();
        assert.equal(await preview.evaluate(() => editorSaved?.node.id), 7306);
      }
    } finally {
      await preview.close();
    }
  });

  test('a shadow keeps its own read-only view and scroll after reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 760 }, acceptDownloads: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const text = Array.from({ length: 50 }, (_, index) => '<p>Line ' + index + '</p>').join('');
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7308, titleHtml: 'Source note', bodyHtml: text, bodyW: 320, bodyH: 160, rolledUp: false },
          { id: 7309, parentId: 7308, titleHtml: 'Shadow note', bodyHtml: text, shadowSourceId: 7308,
            bodyW: 320, bodyH: 160, rolledUp: false }
        ] });
        selectAndPan(nodes[1]);
      });
      const body = preview.locator('.node.selected > .body > .body-content');
      await body.click({ position: { x: 40, y: 70 } });
      const view = preview.getByRole('button', { name: 'Read-only view' });
      await view.click();
      assert.equal(await view.getAttribute('aria-pressed'), 'true');
      assert.equal(await preview.locator('#tbBodyEdit').isVisible(), false);
      await body.dblclick({ position: { x: 40, y: 70 } });
      assert.equal(await preview.evaluate(() => !!tiptapEditor), false);
      await body.locator('.live-preview').evaluate(element => { element.scrollTop = 340; });
      await preview.waitForFunction(() => selected.noteScroll?.[1] === 340);
      const saved = await preview.evaluate(() => MindMap.prepareJmmSave().content);
      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(saved => {
        loadJsonData(JSON.parse(saved));
        select(nodes.find(node => node.id === 7309), { part: 'body' });
      }, saved);
      await preview.waitForFunction(() => selected.el.querySelector('.live-preview')?.scrollTop === 340);
      assert.equal(await view.getAttribute('aria-pressed'), 'true');
      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 7308)));
      await body.dblclick({ position: { x: 40, y: 70 } });
      await body.locator('.ProseMirror[contenteditable="true"]').waitFor();
    } finally {
      await preview.close();
    }
  });

  test('node menus create typed notes and paste a shadow into the body explicitly', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7310, titleHtml: 'Paste destination', bodyHtml: '<p>Reference material</p>', bodyW: 380, bodyH: 220, rolledUp: false },
          { id: 7311, parentId: 7310, titleHtml: 'Original reference', bodyHtml: '<p>The source content</p>' }
        ] });
        selectAndPan(nodes[1]);
      });
      const nodeMenu = preview.locator('#menu');
      const dots = preview.locator('.node.selected > .titlebar > .dots');
      await dots.click();
      await nodeMenu.getByRole('button', { name: 'Copy reference' }).click();
      await preview.getByRole('button', { name: 'Copy shadow reference' }).click();
      await preview.locator('.node .title').getByText('Paste destination', { exact: true }).click();
      assert.equal(await preview.evaluate(() => nodes.length), 2);
      const body = preview.locator('.node.selected > .body > .body-content');
      await body.click({ position: { x: 45, y: 105 } });
      await preview.getByRole('button', { name: 'Body actions' }).click();
      await preview.getByRole('button', { name: 'Paste shadow' }).click();
      assert.deepEqual(await preview.evaluate(() => [selected._source?.id, selected.parent?.id, selected._inBody]),
        [7311, 7310, true]);
      await preview.evaluate(() => selectAndPan(nodes[0]));
      await dots.click();
      await nodeMenu.getByRole('button', { name: 'Create', exact: true }).click();
      await preview.getByRole('button', { name: 'Create child' }).click();
      await preview.locator('.type-menu').getByRole('button', { name: 'Document', exact: true }).click();
      assert.equal(await preview.evaluate(() => selected.bodyType), 'document');
      const sourceMap = await preview.evaluate(() => {
        selectAndPan(nodes.find(node => node.id === 7311));
        return activeJmmId;
      });
      await dots.click();
      await nodeMenu.getByRole('button', { name: 'Copy reference' }).click();
      await preview.getByRole('button', { name: 'Copy node link' }).click();
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7315, titleHtml: 'Other map' }] });
        selectAndPan(nodes[0]);
      });
      await dots.click();
      await nodeMenu.getByRole('button', { name: 'Paste node link' }).click();
      assert.deepEqual(await preview.evaluate(() => [selected.externalReferences[0].documentId, selected.externalReferences[0].targetId]),
        [sourceMap, 7311]);
    } finally {
      await preview.close();
    }
  });

  test('a PDF shadow can publish its local ink layer to the source document', async () => {
    const preview = await browser.newPage({ viewport: { width: 1150, height: 810 }, acceptDownloads: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const content = pdfFixture([[612, 792]]).toString('base64');
      await preview.evaluate(async content => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7312, titleHtml: 'Reading list' },
          { id: 7313, titleHtml: 'PDF source', parentId: 7312, bodyW: 320, bodyH: 300, rolledUp: false,
            attachment: { name: 'Layer sample.pdf', mimeType: 'application/pdf', content } },
          { id: 7314, titleHtml: 'PDF shadow', parentId: 7312, shadowSourceId: 7313, bodyW: 320, bodyH: 300, rolledUp: false }
        ] });
        await MindMap.openPdfViewer(nodes[1]);
        await MindMap.openPdfViewer(nodes[2]);
        setMaximized(true, nodes[2]);
      }, content);
      const layers = preview.getByRole('dialog', { name: 'Layers', exact: true });
      const openLayers = () => preview.locator('#maxOverlay').getByRole('button', { name: 'PDF annotation layers' }).click();
      const visibleInk = () => preview.evaluate(() => nodes.slice(1).map(node =>
        node.el.querySelectorAll('.pdf-page > svg.body-ink > polyline').length));
      await openLayers();
      await layers.getByRole('textbox', { name: 'Layer name' }).fill('Review marks');
      await layers.getByRole('button', { name: 'Add layer' }).click();
      const active = layers.getByRole('button', { name: 'Activate Review marks, This shadow' });
      assert.equal(await active.getAttribute('aria-pressed'), 'true');
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#tbPen').click();
      const ink = preview.locator('#inkOverlay');
      await ink.waitFor();
      const area = await ink.boundingBox();
      await preview.mouse.move(area.x + 35, area.y + 45);
      await preview.mouse.down();
      await preview.mouse.move(area.x + 165, area.y + 65, { steps: 7 });
      await preview.mouse.up();
      await preview.locator('#tbPointer').click();
      assert.deepEqual(await visibleInk(), [0, 1]);
      await preview.locator('#maxOverlay .pdf-view-tools').getByRole('button', { name: 'Attachment actions' }).click();
      const [exported] = await Promise.all([preview.waitForEvent('download'),
        preview.getByRole('button', { name: 'Save attachment with annotations' }).click()]);
      assert.ok((await readFile(await exported.path())).length > Buffer.from(content, 'base64').length);
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.ok(saved.nodes.find(node => node.id === 7314).pdfInkLayers[0].pages[1].includes('polyline'));
      await openLayers();
      await active.locator('.annotation-layer-thumb svg').waitFor();
      await layers.getByRole('button', { name: 'Hide Review marks' }).click();
      assert.deepEqual(await visibleInk(), [0, 0]);
      await layers.getByRole('button', { name: 'Show Review marks' }).click();
      assert.deepEqual(await visibleInk(), [0, 1]);
      await layers.getByRole('combobox', { name: 'Merge into' }).selectOption('document');
      preview.once('dialog', dialog => dialog.accept());
      await layers.getByRole('button', { name: 'Merge', exact: true }).click();
      assert.deepEqual(await visibleInk(), [1, 1]);
      const stored = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.ok(stored.nodes.find(node => node.id === 7313).pdfInk[1].includes('polyline'));
      assert.equal(stored.nodes.find(node => node.id === 7314).pdfInkLayers, undefined);
    } finally {
      await preview.close();
    }
  });

  test('the same layer panel manages canvas, note body, and image ink', async () => {
    for (const bodyType of ['canvas', 'richtext', 'attachment']) {
      const preview = await browser.newPage({ viewport: { width: 1050, height: 840 } });
      preview.setDefaultTimeout(8500);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(async bodyType => {
          const canvas = document.createElement('canvas');
          Object.assign(canvas, { width: 420, height: 500 });
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const bodyHtml = bodyType === 'richtext' ? '<p>Source text remains editable.</p>' : '';
          loadJsonData({ schemaVersion: 2, nodes: [
            { id: 7323, titleHtml: 'Layer types' },
            { id: 7324, parentId: 7323, titleHtml: 'Original', bodyType, bodyHtml, bodyW: 360, bodyH: 300, rolledUp: false,
              ...(bodyType === 'attachment' ? { attachment: { name: 'Canvas.png',
                mimeType: 'image/png', content: canvas.toDataURL().split(',')[1] } } : {}) },
            { id: 7325, parentId: 7323, titleHtml: 'Shadow', shadowSourceId: 7324, bodyType, bodyHtml,
              bodyW: 360, bodyH: 300, rolledUp: false }
          ] });
          setMaximized(true, nodes[2]);
          if (bodyType === 'attachment') await MindMap.prepareImagePreview(nodes[2]);
        }, bodyType);
        const layerButton = preview.locator('#tbLayers');
        const layers = preview.getByRole('dialog', { name: 'Layers', exact: true });
        const strokeCount = () => preview.evaluate(() => nodes.slice(1).map(node =>
          node.el.querySelectorAll('svg.body-ink > polyline').length));
        const addLayer = async name => {
          await layers.getByRole('textbox', { name: 'Layer name' }).fill(name);
          await layers.getByRole('button', { name: 'Add layer' }).click();
        };
        await layerButton.click();
        await addLayer('Local ink');
        await addLayer('Another layer');
        await layers.getByRole('button', { name: 'Move down', exact: true }).click();
        assert.deepEqual(await layers.locator('.annotation-layer-row button:first-child').evaluateAll(buttons =>
          buttons.map(button => button.getAttribute('aria-label'))),
          ['Activate Local ink, This shadow', 'Activate Another layer, This shadow', 'Activate Document ink, Document']);
        await layers.getByRole('button', { name: 'Activate Local ink, This shadow' }).click();
        await layers.getByRole('button', { name: 'Done' }).click();
        await preview.locator('#tbPen').click();
        const overlay = preview.locator('#inkOverlay');
        await overlay.waitFor();
        const box = await overlay.boundingBox();
        await preview.mouse.move(box.x + 45, box.y + 60);
        await preview.mouse.down();
        await preview.mouse.move(box.x + 160, box.y + 85, { steps: 6 });
        await preview.mouse.up();
        await preview.locator('#tbPointer').click();
        assert.deepEqual(await strokeCount(), [0, 1]);
        const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
        assert.match(saved.nodes.find(node => node.id === 7325).bodyInkLayers.find(layer => layer.name === 'Local ink').pages[0],
          /polyline/);
        await preview.evaluate(map => {
          loadJsonData(map);
          setMaximized(true, nodes[2]);
        }, saved);
        if (bodyType === 'attachment') await preview.waitForFunction(() => nodes.slice(1).every(MindMap.imageAnnotationSurface));
        assert.deepEqual(await strokeCount(), [0, 1]);
        await layerButton.click();
        const local = layers.getByRole('button', { name: 'Activate Local ink, This shadow' });
        assert.equal(await local.getAttribute('aria-pressed'), 'true');
        await local.locator('.annotation-layer-thumb svg').waitFor();
        await layers.getByRole('button', { name: 'Hide Local ink' }).click();
        assert.deepEqual(await strokeCount(), [0, 0]);
        await layers.getByRole('button', { name: 'Show Local ink' }).click();
        await layers.getByRole('combobox', { name: 'Merge into' }).selectOption('document');
        preview.once('dialog', dialog => dialog.accept());
        await layers.getByRole('button', { name: 'Merge', exact: true }).click();
        assert.deepEqual(await strokeCount(), [1, 1]);
        await layers.getByRole('button', { name: 'Activate Another layer, This shadow' }).click();
        preview.once('dialog', dialog => dialog.accept());
        await layers.getByRole('button', { name: 'Delete layer' }).click();
        assert.equal(await layers.getByRole('button', { name: 'Activate Another layer, This shadow' }).count(), 0);
        if (bodyType === 'richtext') {
          await layers.getByRole('button', { name: 'Done' }).click();
          await preview.locator('#imageInkDone').click();
          await preview.getByRole('button', { name: 'Edit body' }).click();
          await preview.locator('#maxOverlay .ProseMirror[contenteditable=true]').fill('Updated source text.');
          await preview.locator('#tbDone').click();
          assert.deepEqual(await strokeCount(), [1, 1]);
          assert.match(await preview.evaluate(() => nodes[1].bodyHtml), /Updated source text/);
        }
      } finally {
        await preview.close();
      }
    }
  });

  test('an embedded note can be hidden with its layer and published from a shadow', async () => {
    const preview = await browser.newPage({ viewport: { width: 1050, height: 840 } });
    preview.setDefaultTimeout(8500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7326, titleHtml: 'Layered bodies' },
          { id: 7327, parentId: 7326, titleHtml: 'Shared canvas', bodyType: 'canvas', rolledUp: false },
          { id: 7328, parentId: 7326, titleHtml: 'Canvas shadow', shadowSourceId: 7327, bodyType: 'canvas', rolledUp: false }
        ] });
        setMaximized(true, nodes[2]);
      });
      const layers = preview.getByRole('dialog', { name: 'Layers', exact: true });
      const openLayers = () => preview.locator('#tbLayers').click();
      const children = () => preview.evaluate(() => [7327, 7328].map(id => nodes.find(node => node.id === id).children.map(child => ({
        id: (child._source || child).id, hidden: child.el.hasAttribute('data-hidden-layer')
      }))));
      await openLayers();
      await layers.getByRole('textbox', { name: 'Layer name' }).fill('Draft objects');
      await layers.getByRole('button', { name: 'Add layer' }).click();
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#imageInkDone').click();
      await preview.getByRole('button', { name: 'Body actions' }).click();
      await preview.locator('.type-menu').getByRole('button', { name: 'Node', exact: true }).click();
      const id = await preview.evaluate(() => selected.id);
      assert.deepEqual(await children(), [[], [{ id, hidden: false }]]);
      await preview.locator('#maxOverlay > .node.maximized > .body').click({ position: { x: 28, y: 40 } });
      await openLayers();
      await layers.getByRole('button', { name: 'Activate Draft objects, This shadow' }).locator('.layer-object-preview').waitFor();
      await layers.getByRole('button', { name: 'Hide Draft objects' }).click();
      assert.deepEqual(await children(), [[], [{ id, hidden: true }]]);
      await layers.getByRole('button', { name: 'Show Draft objects' }).click();
      await layers.getByRole('combobox', { name: 'Merge into' }).selectOption('document');
      preview.once('dialog', dialog => dialog.accept());
      await layers.getByRole('button', { name: 'Merge', exact: true }).click();
      assert.deepEqual(await children(), [[{ id, hidden: false }], [{ id, hidden: false }]]);
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#tbUndo').click();
      assert.deepEqual(await children(), [[], [{ id, hidden: false }]]);
      await preview.locator('#tbRedo').click();
      assert.deepEqual(await children(), [[{ id, hidden: false }], [{ id, hidden: false }]]);
      await openLayers();
      await layers.getByRole('textbox', { name: 'Layer name' }).fill('Published objects');
      await layers.getByRole('combobox', { name: 'Layer scope' }).selectOption('document');
      await layers.getByRole('button', { name: 'Add layer' }).click();
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#imageInkDone').click();
      await preview.locator('#maxOverlay .body-canvas .node > .titlebar .title').click();
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Move to layer' }).click();
      await preview.getByRole('button', { name: 'Published objects (Document)', exact: true }).click();
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.equal(saved.nodes.find(node => node.id === id).bodyObjectLayer,
        saved.nodes.find(node => node.id === 7327).bodyInkLayers.find(layer => layer.name === 'Published objects').id);
      await preview.evaluate(map => {
        loadJsonData(map);
        setMaximized(true, nodes.find(node => node.id === 7328));
      }, saved);
      await openLayers();
      await layers.getByRole('button', { name: 'Activate Published objects, Document' }).click();
      preview.once('dialog', dialog => dialog.accept());
      await layers.getByRole('button', { name: 'Delete layer' }).click();
      assert.deepEqual(await children(), [[], []]);
      await layers.getByRole('button', { name: 'Done' }).click();
      await preview.locator('#tbUndo').click();
      assert.deepEqual(await children(), [[{ id, hidden: false }], [{ id, hidden: false }]]);
    } finally {
      await preview.close();
    }
  });

  test('system clipboard paste adds a PDF attachment to the destination note', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const content = pdfFixture([[612, 792]]).toString('base64');
      await preview.evaluate(content => {
        const bytes = Uint8Array.from(atob(content), char => char.charCodeAt(0));
        Object.defineProperty(navigator, 'clipboard', { value: {
          read: async () => [{ types: ['application/pdf'],
            getType: async () => new Blob([bytes], { type: 'application/pdf' }) }]
        } });
        loadJsonData({ schemaVersion: 2, nodes: [{ id: 7316, titleHtml: 'Clipboard target' }] });
        selectAndPan(nodes[0]);
      }, content);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Paste from clipboard' }).click();
      await preview.waitForFunction(() => selected?.attachment?.mimeType === 'application/pdf');
      assert.deepEqual(await preview.evaluate(() => [selected.parent.id, selected.attachment.content]), [7316, content]);
    } finally {
      await preview.close();
    }
  });

  test('switching from Pen to Pointer keeps a full-screen body open and saves the ink', async () => {
    const preview = await browser.newPage({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Full-screen note', nodes: [{
          id: 7320, titleHtml: 'Full-screen note', bodyHtml: '<p>Existing note text</p>',
          rolledUp: false, bodyW: 310, bodyH: 190
        }] });
        selectAndPan(nodes[0]);
      });
      await preview.locator('#tbMax').tap();
      const body = preview.locator('#maxOverlay.open > .node.maximized > .body > .body-content');
      await body.dblclick();
      await body.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await preview.locator('#editAnnotate').tap();
      await preview.locator('#tbHighlighter').tap();
      await preview.locator('#tbPen').tap();
      const ink = preview.locator('#inkOverlay');
      await ink.waitFor();
      const area = await ink.boundingBox();
      await preview.mouse.move(area.x + 60, area.y + 110);
      await preview.mouse.down();
      await preview.mouse.move(area.x + 160, area.y + 135, { steps: 6 });
      await preview.mouse.up();
      assert.equal(await preview.evaluate(() => inkOverlay.strokes.length), 1);

      const pointer = preview.locator('#tbPointer');
      await pointer.tap();
      assert.deepEqual(await preview.evaluate(() => ({
        fullScreen: editorSaved?.node.id ?? null,
        pointerOwner: pointerAnnotation?.owner?.id,
        drawing: editorAnnotating
      })), { fullScreen: 7320, pointerOwner: 7320, drawing: false });
      assert.equal(await pointer.getAttribute('aria-pressed'), 'true');
      assert.equal(await ink.isVisible(), false);
      await body.getByText('Existing note text', { exact: true }).waitFor();
      await body.locator('svg.body-ink polyline').waitFor({ state: 'attached' });

      await preview.locator('#tbPen').tap();
      await ink.waitFor();
      assert.deepEqual(await preview.evaluate(() => [editorSaved?.node.id, inkOverlay.strokes.length]), [7320, 1]);
      await pointer.tap();
      await preview.locator('#imageInkDone').tap();
      assert.equal(await body.isVisible(), true);
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      assert.equal(await preview.evaluate(() => nodes[0].el.querySelectorAll('svg.body-ink polyline').length), 1);
    } finally {
      await preview.close();
    }
  });

  test('long press and annotation belong to the nested full-screen node', async () => {
    const preview = await browser.newPage({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6500);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const touch = await preview.context().newCDPSession(preview);
      const body = preview.locator('#maxOverlay > .node:not([hidden]) > .body');
      for (const bodyType of ['canvas', 'richtext']) {
        await preview.evaluate(type => {
          loadJsonData({ schemaVersion: 2, name: 'Nested gestures', nodes: [
            { id: 7300, titleHtml: 'Outer Canvas', bodyType: 'canvas', rolledUp: false, bodyW: 330, bodyH: 290 },
            { id: 7301, titleHtml: 'Inner node', parentId: 7300, inBody: true, isNestedMapRoot: true,
              bodyType: type, rolledUp: false, bodyW: 230, bodyH: 165, x: 35, y: 45,
              background: { type: 'color', color: '#e3f2fd' }, bodyHtml: type === 'richtext' ? '<p>Existing note text</p>' : '' }
          ] });
          select(nodes[0]);
          panToNodeInstant(nodes[0]);
        }, bodyType);
        await preview.locator('#tbMax').tap();
        await preview.locator('#maxOverlay').getByText('Inner node', { exact: true }).tap();
        await preview.locator('#tbMax').tap();
        await preview.waitForFunction(() => editorSaved?.node.id === 7301);

        const bounds = await body.boundingBox();
        const spot = { x: bounds.x + 180, y: bounds.y + 220 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [spot] });
        const create = preview.locator('.type-menu').getByRole('button', { name: 'Node', exact: true });
        await create.waitFor();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await create.tap();
        assert.equal(await preview.evaluate(() => selected.parent.id), 7301);

        await body.tap({ position: { x: 50, y: 75 } });
        assert.equal(await preview.evaluate(() => selected.id), 7301);
        await preview.locator('#tbBodyEdit').tap();
        await preview.locator(bodyType === 'canvas' ? '#tbPen' : '#editAnnotate').tap();
        const ink = preview.locator('#inkOverlay');
        await ink.waitFor();
        const surface = await ink.boundingBox();
        const start = { x: surface.x + 42, y: surface.y + 65 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        for (const offset of [20, 40, 60]) {
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + offset, y: start.y + offset / 3 }] });
        }
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        assert.deepEqual(await preview.evaluate(() => [(bodyAnnotationNode || editingNode).id, inkOverlay.strokes.length]), [7301, 1]);

        await preview.locator('#tbPointer').tap();
        assert.equal(await preview.evaluate(() => editorSaved?.node.id), 7301);
        await body.locator('svg.body-ink polyline').waitFor();
        assert.deepEqual(await preview.evaluate(() => {
          const map = MindMap.prepareJmmSave().content;
          loadJsonData(JSON.parse(map));
          return nodes.slice(0, 2).map(node => [node.id, node.el.querySelector('svg.body-ink polyline')?.closest('.node') === node.el]);
        }), [[7300, false], [7301, true]]);
        if (bodyType === 'richtext') await preview.getByText('Existing note text', { exact: true }).waitFor();
      }
    } finally {
      await preview.close();
    }
  });

  test('Canvas body pans independently and restores its local viewport after reopening', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Canvas view', nodes: [
          { id: 7260, titleHtml: 'Sandbox', bodyType: 'canvas', rolledUp: false, bodyW: 420, bodyH: 270,
            background: { type: 'color', color: '#e3f2fd' } },
          { id: 7261, titleHtml: 'Island', parentId: 7260, inBody: true, isNestedMapRoot: true, x: 70, y: 60 }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
      });
      const body = preview.locator('.canvas-viewport');
      await preview.waitForFunction(() => nodes[0].el.querySelector('.body').getBoundingClientRect().height >= 270);
      const state = () => preview.evaluate(() => ({
        outer: [canvas.scrollLeft, canvas.scrollTop, pinchScale],
        inner: [nodes[0].innerPanX ?? 0, nodes[0].innerPanY ?? 0, nodes[0].innerZoom ?? 1],
        island: [nodes[1].x, nodes[1].y]
      }));
      const before = await state();
      const box = await body.boundingBox();
      await preview.mouse.move(box.x + 300, box.y + 143);
      await preview.mouse.down();
      await preview.mouse.move(box.x + 246, box.y + 190, { steps: 6 });
      await preview.mouse.up();
      const panned = await state();
      assert.deepEqual(panned.outer, before.outer);
      assert.deepEqual(panned.island, before.island);
      assert.ok(Math.abs(panned.inner[0] + 54) < 1 && Math.abs(panned.inner[1] - 47) < 1, JSON.stringify(panned));
      const island = preview.locator('.body-canvas .titlebar');
      const position = await island.boundingBox();
      await preview.mouse.move(position.x + 40, position.y + 14);
      await preview.mouse.down();
      await preview.mouse.move(position.x + 87, position.y + 45, { steps: 7 });
      await preview.mouse.up();
      const moved = await state();
      assert.deepEqual(moved.inner, panned.inner);
      assert.ok(moved.island[0] > panned.island[0] + 30, JSON.stringify(moved));

      const touch = await preview.context().newCDPSession(preview);
      const touchPan = async () => {
        const view = await body.boundingBox();
        const start = { x: view.x + 325, y: view.y + 150 };
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + 58, y: start.y + 30 }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        return start;
      };
      await touchPan();
      const touchPanned = await state();
      assert.ok(touchPanned.inner[0] > moved.inner[0] + 45, JSON.stringify(touchPanned));
      assert.deepEqual(touchPanned.outer, moved.outer);
      assert.deepEqual(touchPanned.island, moved.island);

      await preview.evaluate(() => select(nodes[0]));
      await preview.locator('#tbMax').tap();
      await preview.locator('#maxOverlay.open').waitFor();
      const fullscreenBefore = await body.boundingBox();
      await touchPan();
      const fullscreen = await state();
      assert.ok(fullscreen.inner[0] > touchPanned.inner[0] + 45, JSON.stringify(fullscreen));
      assert.equal(await preview.locator('#editBar').isVisible(), true, 'Panning keeps the Canvas toolbar open');
      assert.equal((await body.boundingBox()).y, fullscreenBefore.y, 'Panning keeps the viewport in place');

      await preview.locator('#editAnnotate').tap();
      await preview.locator('#inkOverlay').waitFor();
      await preview.locator('#annText').tap();
      const origin = await touchPan();
      const afterInk = await state();
      assert.ok(afterInk.inner[0] > fullscreen.inner[0] + 45, JSON.stringify(afterInk));
      assert.equal(await preview.locator('#editBar').isVisible(), true);
      await preview.mouse.move(origin.x, origin.y);
      await preview.mouse.wheel(0, -120);
      await preview.waitForFunction(() => nodes[0].innerZoom > 1);
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      const finalView = (await state()).inner;
      await preview.evaluate(() => {
        const map = JSON.parse(MindMap.prepareJmmSave().content);
        if ('innerPanX' in map.nodes[0] || 'innerZoom' in map.nodes[0]) throw new Error('Inner viewport exported');
        loadJsonData(map);
      });
      assert.deepEqual((await state()).inner, finalView);
      const reopened = await body.boundingBox();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: reopened.x + 30, y: reopened.y + 35 }] });
      await preview.locator('.type-menu').getByRole('button', { name: 'Canvas', exact: true }).waitFor();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.deepEqual((await state()).inner, finalView);
    } finally {
      await preview.close();
    }
  });

  test('canvas ink stays on a styled body in both views and after saving', async () => {
    const preview = await browser.newPage({ viewport: { width: 520, height: 780 }, isMobile: true, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Canvas ink', nodes: [{ id: 7265, titleHtml: 'Root' }] });
      });
      await preview.mouse.click(55, 176, { button: 'right' });
      await preview.locator('.type-menu').getByRole('button', { name: 'Canvas', exact: true }).click();
      const id = await preview.evaluate(() => {
        panToNodeInstant(selected);
        return selected.id;
      });
      await preview.locator('.node.selected > .titlebar > .rollup').tap();
      await preview.waitForFunction(() => selected.el.querySelector('.canvas-viewport.open') && !selected._justSelected);
      const dots = preview.locator('.node.selected > .titlebar > .dots');
      await dots.tap();
      await preview.locator('#menu').getByRole('button', { name: 'Node properties' }).tap();
      await preview.locator('#nodeSettings').getByRole('button', { name: 'Color', exact: true }).tap();
      await preview.locator('#colorPickerMenu [data-color="#e3f2fd"]').tap();
      await preview.locator('#nodeSettings').getByRole('button', { name: 'Apply', exact: true }).tap();
      await dots.tap();
      await preview.getByRole('button', { name: 'Annotate canvas' }).tap();

      const touch = await preview.context().newCDPSession(preview);
      const draw = async (x, y) => {
        const view = await preview.locator('#inkOverlay').boundingBox();
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: view.x + x, y: view.y + y }] });
        for (const distance of [15, 30, 45, 60]) {
          await touch.send('Input.dispatchTouchEvent', {
            type: 'touchMove', touchPoints: [{ x: view.x + x + distance, y: view.y + y + distance / 5 }]
          });
        }
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      const state = () => preview.evaluate(() => {
        const bounds = inkOverlay.wrap.getBoundingClientRect();
        return {
          full: editorMaximized,
          strokes: inkOverlay.strokes.map(stroke => stroke.pts[0]),
          drawn: inkOverlay.penCtx.getImageData(0, 0, 95, 72).data.some((value, index) => index % 4 === 3 && value > 0),
          target: document.elementFromPoint(bounds.left + 25, bounds.top + 30)?.id
        };
      });
      await draw(24, 28);
      const inline = await state();
      assert.equal(inline.full, false);
      assert.equal(inline.target, 'inkOverlay');
      assert.equal(inline.drawn, true);
      assert.equal(inline.strokes.length, 1);
      await preview.locator('#tbUndo').tap();
      assert.equal((await state()).drawn, false);
      await preview.locator('#tbRedo').tap();
      assert.deepEqual((await state()).strokes, inline.strokes);

      const position = () => preview.evaluate(id => {
        const node = nodes.find(item => item.id === id);
        const body = node.el.querySelector(':scope > .body > .body-content').getBoundingClientRect();
        const overlay = inkOverlay.wrap.getBoundingClientRect();
        return { body: [body.x, body.y], overlay: [overlay.x, overlay.y] };
      }, id);
      const beforeDrag = await position();
      const title = await preview.locator('.node.selected > .titlebar > .title').boundingBox();
      const start = { x: title.x + title.width / 2, y: title.y + title.height / 2 };
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
      for (const offset of [18, 36, 54]) {
        await touch.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x: start.x + offset, y: start.y + offset / 2 }]
        });
      }
      await preview.waitForFunction(({ id, x }) => drag?.n.id === id && drag.n.el.getBoundingClientRect().left > x + 12, {
        id, x: beforeDrag.body[0]
      });
      const duringDrag = await position();
      assert.ok(duringDrag.body[0] > beforeDrag.body[0] + 12, JSON.stringify({ beforeDrag, duringDrag }));
      assert.deepEqual(duringDrag.overlay, duringDrag.body);
      assert.equal((await state()).drawn, true);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const afterDrag = await position();
      assert.deepEqual(afterDrag.overlay, afterDrag.body);

      await preview.locator('#tbMax').tap();
      await preview.waitForFunction(() => editorMaximized && inkOverlay.wrap.offsetHeight > 300);
      assert.deepEqual((await state()).strokes, inline.strokes);
      await draw(43, 50);
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      const restored = await state();
      assert.equal(restored.full, false);
      assert.equal(restored.target, 'inkOverlay');
      assert.equal(restored.drawn, true);
      assert.equal(restored.strokes.length, 2);
      assert.deepEqual(restored.strokes[0], inline.strokes[0]);

      await preview.locator('#tbDone').tap();
      const ink = preview.locator('.canvas-viewport > .body-canvas > svg.body-ink');
      assert.equal(await ink.locator('polyline').count(), 2);
      assert.equal(await preview.locator('#inkOverlay').isVisible(), false);
      await preview.locator('#tbUndo').tap();
      assert.equal(await ink.count(), 0);
      await preview.locator('#tbRedo').tap();
      assert.equal(await ink.locator('polyline').count(), 2);

      await preview.locator('#tbMax').tap();
      await preview.locator('#editAnnotate').tap();
      assert.equal((await state()).strokes.length, 2);
      await preview.locator('#annText').tap();
      await preview.locator('#tbBack').tap();
      await preview.locator('#maxOverlay').waitFor({ state: 'hidden' });
      assert.equal(await ink.locator('polyline').count(), 2);

      const left = (await ink.boundingBox()).x;
      const body = await preview.locator('.canvas-viewport').boundingBox();
      await preview.mouse.move(body.x + 50, body.y + 26);
      await preview.mouse.down();
      await preview.mouse.move(body.x + 76, body.y + 26, { steps: 5 });
      await preview.mouse.up();
      assert.ok(Math.abs((await ink.boundingBox()).x - left - 26) < 1);

      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.equal(await ink.locator('polyline').count(), 2);
      assert.equal(await preview.evaluate(id => {
        const node = nodes.find(n => n.id === id);
        return getComputedStyle(node.el.querySelector('.canvas-viewport')).backgroundColor;
      }, id), 'rgb(227, 242, 253)');
    } finally {
      await preview.close();
    }
  });

  test('selected bodies show a temporary thick frame without changing the body size', async () => {
    const preview = await browser.newPage({ viewport: { width: 940, height: 700 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7918, titleHtml: 'Framed note', bodyHtml: '<p>Framed body</p>',
            x: 275, y: 200, bodyW: 245, bodyH: 120, rolledUp: false },
          { id: 7919, titleHidden: true, pillShape: 'unframed', bodyHtml: '<p>Borderless body</p>',
            x: 550, y: 225, bodyW: 245, bodyH: 120, rolledUp: false }
        ] });
        select(null);
        panToNodeInstant(nodes[0]);
      });
      const bodies = preview.locator('#content > .node > .body.open');
      const framed = bodies.filter({ hasText: 'Framed body' });
      const borderless = bodies.filter({ hasText: 'Borderless body' });
      const ring = body => body.evaluate(el => {
        const style = getComputedStyle(el, '::after');
        return [style.content, style.borderLeftWidth, style.pointerEvents];
      });
      const size = body => body.evaluate(el => [el.clientWidth, el.clientHeight]);
      const normalSize = await size(framed);
      const borderlessSize = await size(borderless);
      assert.equal((await ring(framed))[0], 'none');
      assert.equal((await ring(borderless))[0], 'none');
      await framed.getByText('Framed body', { exact: true }).tap();
      assert.deepEqual(await ring(framed), ['""', '4px', 'none']);
      assert.deepEqual(await size(framed), normalSize);
      await borderless.getByText('Borderless body', { exact: true }).tap();
      assert.equal((await ring(framed))[0], 'none');
      assert.deepEqual(await ring(borderless), ['""', '4px', 'none']);
      assert.deepEqual(await size(borderless), borderlessSize);
      assert.equal(await borderless.evaluate(el => getComputedStyle(el).borderLeftColor), 'rgba(0, 0, 0, 0)');
      await preview.locator('#content > .node > .titlebar').getByText('Framed note', { exact: true }).dblclick();
      await preview.locator('.node.editing[data-field="title"]').waitFor();
      assert.equal((await ring(framed))[0], 'none');
      assert.equal((await ring(borderless))[0], 'none');
    } finally {
      await preview.close();
    }
  });

  test('all four text label frame edges drag on the map and over an attached image', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 740 }, hasTouch: true });
    preview.setDefaultTimeout(10000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        const image = document.createElement('canvas');
        image.width = image.height = 320;
        const attachment = { name: 'Targets.png', mimeType: 'image/png', content: image.toDataURL().split(',')[1] };
        loadJsonData({ schemaVersion: 2, name: 'Label frames', nodes: [
          { id: 7920, titleHtml: 'Map', x: 400, y: 170, branchLayout: 'absolute' },
          { id: 7921, titleHtml: 'Picture', parentId: 7920, attachment, x: 425, y: 245,
            bodyW: 335, bodyH: 275, rolledUp: false },
          { id: 7922, x: 170, y: 275, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p>Map label</p>', rolledUp: false },
          { id: 7923, parentId: 7921, titleHidden: true, pillShape: 'unframed', inBody: true, isNestedMapRoot: true,
            attachmentAnchor: { page: 0, x: 0.23, y: 0.28 }, bodyHtml: '<p>Image label</p>', rolledUp: false }
        ] });
        restoreJmmViewport({ zoom: 1, originX: 0, originY: 0, centerX: 492, centerY: 390 });
      });
      await preview.waitForFunction(() => MindMap.imageAnnotationSurface(nodes.find(n => n.id === 7921)));
      const frame = (id, side) => preview.evaluate(({ id, side }) => {
        const box = nodes.find(n => n.id === id).el.querySelector(':scope > .body.open').getBoundingClientRect();
        const positions = {
          top: { x: box.left + box.width / 2, y: box.top + 5 },
          right: { x: box.right - 5, y: box.top + box.height / 2 },
          bottom: { x: box.left + box.width / 2, y: box.bottom - 5 },
          left: { x: box.left + 5, y: box.top + box.height / 2 }
        };
        return positions[side];
      }, { id, side });
      const position = id => preview.evaluate(id => {
        const node = nodes.find(n => n.id === id);
        return { x: node.x, y: node.y, anchor: node.attachmentAnchor };
      }, id);
      const edges = [['top', 36, 20], ['right', -24, -18], ['bottom', 24, 18], ['left', -29, -15]];
      for (const [side, dx, dy] of edges) {
        const start = await frame(7922, side);
        const before = await position(7922);
        await preview.mouse.move(start.x, start.y);
        await preview.mouse.down();
        await preview.mouse.move(start.x + dx, start.y + dy, { steps: 5 });
        await preview.mouse.up();
        assert.deepEqual(await position(7922), { x: before.x + dx, y: before.y + dy, anchor: undefined }, side);
      }
      await preview.locator('.text-label > .body.open > .body-content').getByText('Map label', { exact: true }).dblclick();
      await preview.locator('.node.editing .ProseMirror').waitFor();
      await preview.getByRole('button', { name: 'Done', exact: true }).tap();

      const label = preview.locator('.text-label > .body.open').filter({ hasText: 'Map label' });
      const grip = await label.locator(':scope > .resize').boundingBox();
      const body = await label.boundingBox();
      const beforeResize = await position(7922);
      await preview.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await preview.mouse.down();
      await preview.mouse.move(grip.x + grip.width / 2 + 20, grip.y + grip.height / 2 + 18, { steps: 5 });
      await preview.mouse.up();
      const resized = await label.boundingBox();
      assert.ok(resized.width >= body.width + 18 && resized.height >= body.height + 16);
      assert.deepEqual(await position(7922), beforeResize);

      const originalAnchor = (await position(7923)).anchor;
      const touch = await preview.context().newCDPSession(preview);
      for (const [side, dx, dy] of edges) {
        const start = await frame(7923, side);
        const before = await position(7923);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove',
          touchPoints: [{ x: start.x + dx, y: start.y + dy }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const moved = await position(7923);
        assert.ok(Math.abs(moved.x - before.x - dx) < 2 && Math.abs(moved.y - before.y - dy) < 2, side);
        assert.equal(Math.sign(moved.anchor.x - before.anchor.x), Math.sign(dx), side);
        assert.equal(Math.sign(moved.anchor.y - before.anchor.y), Math.sign(dy), side);
      }
      const moved = await position(7923);
      assert.notDeepEqual(moved.anchor, originalAnchor);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual((await position(7923)).anchor, moved.anchor);
    } finally {
      await preview.close();
    }
  });

  test('right-click opens the node menu for unselected text labels', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 660 }, hasTouch: true });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7930, titleHtml: 'Root', x: 280, y: 180 },
          { id: 7931, x: 425, y: 240, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p>Right-click this label</p>', rolledUp: false }
        ] });
        panToNodeInstant(nodes[1]);
        select(nodes[0]);
        document.addEventListener('contextmenu', event => { window.labelContextHandled = event.defaultPrevented; });
      });
      const label = preview.locator('.text-label');
      const menu = preview.locator('#menu');
      for (const rolled of [false, true]) {
        await preview.evaluate(rolled => { nodes[1].setRolled(rolled, { animate: false }); select(nodes[0]); }, rolled);
        assert.ok(await label.evaluate(el => !el.classList.contains('selected')));
        await label.locator(rolled ? '.compact-note' : '.body.open > .body-content')
          .getByText('Right-click this label', { exact: true }).click({ button: 'right' });
        assert.deepEqual(await preview.evaluate(() => [selected.id, window.labelContextHandled]), [7931, true]);
        await menu.getByRole('button', { name: 'Edit title', exact: true }).waitFor({ timeout: 5000 });
        await preview.mouse.click(8, 640);
        await menu.waitFor({ state: 'hidden', timeout: 5000 });
      }
      await preview.evaluate(() => { nodes[1].setRolled(false, { animate: false }); openTiptapEditor(nodes[1], 'body'); });
      await label.locator('.ProseMirror[contenteditable="true"]').getByText('Right-click this label', { exact: true })
        .click({ button: 'right' });
      await preview.locator('.type-menu').getByRole('button', { name: 'Paste', exact: true }).waitFor({ timeout: 5000 });
      assert.ok(await menu.isHidden());
    } finally {
      await preview.close();
    }
  });

  test('editing a text label body respects Show title', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 660 }, hasTouch: true });
    preview.setDefaultTimeout(8000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, nodes: [
          { id: 7940, titleHtml: 'Root', x: 280, y: 180 },
          { id: 7941, titleHtml: 'Label caption', x: 425, y: 240, titleHidden: true, pillShape: 'unframed',
            bodyHtml: '<p>Label body text</p>', rolledUp: false }
        ] });
        selectAndPan(nodes[1]);
      });
      const label = preview.locator('.node.selected');
      const title = label.locator(':scope > .titlebar > .title');
      const body = label.locator(':scope > .body > .body-content');
      const done = preview.getByRole('button', { name: 'Done', exact: true });
      const editBody = () => body.getByText('Label body text', { exact: true }).dblclick();
      const editor = body.locator('.ProseMirror[contenteditable="true"]');
      const menu = preview.locator('#menu');
      const openMenu = () => label.locator(':scope > .titlebar > .dots').tap();

      await editBody();
      await editor.waitFor();
      assert.ok(await title.isHidden());
      assert.equal(await title.evaluate(el => getComputedStyle(el.parentElement).position), 'absolute');
      await done.tap();

      await openMenu();
      await menu.getByRole('button', { name: 'Edit title', exact: true }).tap();
      await title.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await done.tap();
      assert.ok(await title.isHidden());

      await openMenu();
      await menu.getByRole('button', { name: 'Node properties', exact: true }).tap();
      await preview.getByRole('checkbox', { name: 'Show title', exact: true }).check();
      await preview.locator('#nodeSettings').getByRole('button', { name: 'Apply', exact: true }).tap();
      await editBody();
      await editor.waitFor();
      assert.ok(await title.isVisible());
      assert.equal(await title.textContent(), 'Label caption');
    } finally {
      await preview.close();
    }
  });

  test('floating text labels retain title visibility, compact preview, and frame shadow', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.mouse.click(700, 390, { button: 'right' });
      await preview.locator('.type-menu').getByRole('button', { name: 'Text label' }).click();
      const noteId = await preview.evaluate(() => {
        if (!selected.isFloatingRoot || !selected.titleHidden || selected.rolledUp) throw new Error('Expected open floating label');
        selected.bodyHtml = '<p>First line of a compact preview with enough text to wrap and clip at one and a half lines.</p>';
        selected.setRolled(true);
        return selected.id;
      });
      await preview.waitForFunction(() => selected.el.classList.contains('rolled'));
      const label = preview.locator('.node.title-hidden.selected');
      await label.locator(':scope > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Node properties' }).click();
      await preview.getByRole('checkbox', { name: 'Frame shadow' }).check();
      await preview.locator('#nodeSettings').getByRole('button', { name: 'Apply', exact: true }).click();
      assert.match(await label.locator('.compact-note').textContent(), /^First line of a compact preview/);
      const previewHeight = await label.locator('.compact-note > span').evaluate(el =>
        el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight));
      assert.ok(previewHeight > 1.3 && previewHeight < 1.7, previewHeight);
      await preview.evaluate(() => loadJsonData(JSON.parse(MindMap.prepareJmmSave().content)));
      assert.deepEqual(await preview.evaluate(id => {
        const note = nodes.find(n => n.id === id);
        return [note.titleHidden, note.frameShadow, note.pillShape, note.rolledUp];
      }, noteId), [true, true, 'unframed', true]);
    } finally {
      await preview.close();
    }
  });

  test('Invisible frame keeps body focus and resize controls and survives reopening a JMM', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 1020, height: 760 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 9, nodes: [
          { id: 7950, titleHtml: 'Root' },
          { id: 7951, parentId: 7950, titleHtml: 'Frame example', bodyHtml: '<p>Body to display</p>',
            bodyW: 255, bodyH: 165, frameShadow: true, rolledUp: false },
          { id: 7952, parentId: 7950, titleHtml: 'Styled example', bodyHtml: '<p>Paper color to keep</p>',
            background: { type: 'color', color: '#f8e6c4' }, bodyFrameInvisible: true, rolledUp: false }
        ] });
        selectAndPan(nodes[1]);
      });
      const note = preview.locator('.node').filter({ hasText: 'Frame example' });
      const body = note.locator(':scope > .body.open');
      const resize = body.locator(':scope > .resize');
      const otherTitle = preview.locator('.title').getByText('Styled example', { exact: true });
      const properties = preview.getByRole('dialog', { name: 'Node properties' });
      const openProperties = async () => {
        await preview.waitForFunction(() => selected && !selected._justSelected);
        await note.locator(':scope > .titlebar > .dots').click();
        await preview.locator('#menu').getByRole('button', { name: 'Node properties' }).click();
        await properties.waitFor();
      };
      const size = () => body.evaluate(el => [el.offsetWidth, el.offsetHeight]);
      const initial = await size();
      assert.ok(await resize.isHidden());
      assert.notEqual(await body.evaluate(el => getComputedStyle(el).borderRightColor), 'rgba(0, 0, 0, 0)');
      await openProperties();
      await properties.getByRole('checkbox', { name: 'Invisible frame' }).check();
      await properties.getByRole('button', { name: 'Apply', exact: true }).click();
      await otherTitle.click();
      await preview.waitForFunction(() => {
        const n = nodes.find(node => node.id === 7951);
        return getComputedStyle(n.el.querySelector(':scope > .body')).borderRightColor === 'rgba(0, 0, 0, 0)';
      });
      assert.deepEqual(await body.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el, '::after').content]),
        ['rgba(0, 0, 0, 0)', 'none']);
      assert.equal(await note.evaluate(el => getComputedStyle(el).filter), 'none');
      const styledBody = preview.locator('.node').filter({ hasText: 'Styled example' }).locator(':scope > .body.open');
      assert.equal(await styledBody.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(248, 230, 196)');
      assert.ok(await resize.isHidden());
      await body.getByText('Body to display', { exact: true }).click();
      await resize.waitFor();
      assert.match(await body.evaluate(el => getComputedStyle(el, '::after').boxShadow), /rgb\(25, 118, 210\)/);
      assert.deepEqual(await size(), initial);
      await note.locator(':scope > .titlebar > .title').click();
      await resize.waitFor({ state: 'hidden' });

      const archive = await readFile(await (await downloadMapArchive(preview)).path());
      await preview.reload();
      await preview.waitForFunction(() => initComplete);
      const chooser = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').click();
      await preview.getByRole('button', { name: 'Import JMM' }).click();
      await (await chooser).setFiles({ name: 'Invisible frame.jmm', mimeType: 'application/zip', buffer: archive });
      await preview.waitForFunction(() => nodes.some(node => node.id === 7951 && node.bodyFrameInvisible === true));
      await preview.evaluate(() => selectAndPan(nodes.find(node => node.id === 7951)));
      await openProperties();
      assert.ok(await properties.getByRole('checkbox', { name: 'Invisible frame' }).isChecked());
      await properties.getByRole('checkbox', { name: 'Invisible frame' }).uncheck();
      await properties.getByRole('button', { name: 'Apply', exact: true }).click();
      await preview.waitForFunction(() => getComputedStyle(selected.el.querySelector(':scope > .body')).borderRightColor !== 'rgba(0, 0, 0, 0)');
      assert.notEqual(await note.evaluate(el => getComputedStyle(el).filter), 'none');
      assert.deepEqual(await size(), initial);
    } finally {
      await preview.close();
    }
  });

  test('shadow menus reveal their original and imported shadow loops are detached', async () => {
    const preview = await browser.newPage({ viewport: { width: 900, height: 620 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Shadow navigation', nodes: [
          { id: 7290, titleHtml: 'Root' },
          { id: 7291, titleHtml: 'Folder', parentId: 7290, folded: true },
          { id: 7292, titleHtml: 'Original', parentId: 7291 },
          { id: 7293, titleHtml: 'Shadow', parentId: 7290, shadowSourceId: 7292 },
          { id: 7294, titleHtml: 'Cycle one', parentId: 7290, shadowSourceId: 7295 },
          { id: 7295, titleHtml: 'Cycle two', parentId: 7290, shadowSourceId: 7294 }
        ] });
        if (nodes[4]._isShadow || nodes[5]._isShadow) throw new Error('Circular shadows imported');
        if (createShadowNode(nodes[3], nodes[0])) throw new Error('Shadow of a shadow created');
        select(nodes[3]);
        panToNodeInstant(selected);
      });
      await preview.waitForFunction(() => selected && !selected._justSelected);
      await preview.locator('.node.selected > .titlebar > .dots').click();
      await preview.locator('#menu').getByRole('button', { name: 'Go to source' }).click();
      assert.deepEqual(await preview.evaluate(() => [selected.id, selected.el.isConnected, nodes[1].folded]), [7292, true, false]);
    } finally {
      await preview.close();
    }
  });

  test('attachment sibling and caret-placed floating attachment survive reopening and native edit', async () => {
    const preview = await browser.newPage({ viewport: { width: 1000, height: 690 } });
    preview.setDefaultTimeout(8000);
    const siblingBytes = Buffer.from('Sibling content');
    const bodyBytes = Buffer.from('Body attachment content');
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Attachment placement', nodes: [
          { id: 7180, titleHtml: 'Root' },
          { id: 7181, parentId: 7180, titleHtml: 'Project', side: 'left', rolledUp: false, bodyW: 360, bodyH: 225,
            bodyHtml: '<p>Before after</p>' },
          { id: 7182, parentId: 7180, titleHtml: 'Next project', side: 'left' }
        ] });
        select(nodes[1]);
        panToNodeInstant(selected);
      });
      await preview.locator('#btnAddSibling').click({ delay: 520 });
      const siblingPicker = preview.waitForEvent('filechooser');
      await preview.getByRole('button', { name: 'Attachment sibling' }).click();
      await (await siblingPicker).setFiles({ name: 'Sibling.txt', mimeType: 'text/plain', buffer: siblingBytes });
      await preview.waitForFunction(() => selected?.attachment?.name === 'Sibling.txt');
      assert.deepEqual(await preview.evaluate(() => nodes[0].children.map(n => [n.titleHtml, n.side])),
        [['Project', 'left'], ['Sibling.txt', 'left'], ['Next project', 'left']]);

      await preview.evaluate(() => {
        const note = nodes.find(n => n.id === 7181);
        select(note);
        panToNodeInstant(note);
        openTiptapEditor(note, 'body');
      });
      const paragraph = preview.locator('.node.editing .ProseMirror p').first();
      const caretX = await paragraph.evaluate(p => {
        p.parentElement.focus();
        window.getSelection().collapse(p.firstChild, 7);
        const caret = window.getSelection().getRangeAt(0).getBoundingClientRect();
        return caret.left - p.closest('.body').getBoundingClientRect().left;
      });
      await preview.locator('#editPlus').click();
      await preview.evaluate(() => window.getSelection().removeAllRanges());
      const bodyPicker = preview.waitForEvent('filechooser');
      await preview.getByRole('button', { name: 'Attachment', exact: true }).click();
      await (await bodyPicker).setFiles({ name: 'Body.txt', mimeType: 'text/plain', buffer: bodyBytes });
      await preview.waitForFunction(() => nodes.some(n => n.attachment?.name === 'Body.txt'));
      const placement = () => preview.evaluate(() => {
        const child = nodes.find(n => n.attachment?.name === 'Body.txt');
        return [child.id, child.parent.id, child._inBody, child.isNestedMapRoot, child.x, child.y];
      });
      const inserted = await placement();
      assert.deepEqual(inserted.slice(1, 4), [7181, true, true]);
      assert.ok(Math.abs(inserted[4] - caretX) <= 2);
      assert.equal(await paragraph.textContent(), 'Before after');

      const download = await downloadMapArchive(preview);
      const archive = await readFile(await download.path());
      const open = preview.waitForEvent('filechooser');
      await preview.locator('#tbBack').click();
      await preview.getByRole('button', { name: 'Import JMM' }).click();
      await (await open).setFiles({ name: 'Attachment placement.jmm', mimeType: 'application/zip', buffer: archive });
      await preview.waitForFunction(() => nodes.some(n => n.attachment?.name === 'Body.txt'));
      assert.deepEqual(await placement(), inserted);
      assert.equal(await preview.evaluate(() => nodes[0].children[1].attachment.name), 'Sibling.txt');

      await preview.evaluate(id => {
        panToNodeInstant(nodes.find(n => n.id === 7181));
        select(nodes.find(n => n.id === id));
      }, inserted[0]);
      await preview.waitForFunction(() => selected && !selected._justSelected);
      const bodyNode = preview.locator('.title').getByText('Body.txt', { exact: true }).locator('xpath=../..');
      await bodyNode.locator(':scope > .titlebar > .dots').click();
      await preview.locator('#menu button[title="Attachment actions"]').click();
      const bodyDownload = preview.waitForEvent('download');
      await preview.locator('#attachmentMenu').getByRole('button', { name: 'Save attachment', exact: true }).click();
      assert.deepEqual(await readFile(await (await bodyDownload).path()), bodyBytes);
      const native = await preview.evaluate(id => {
        const metadata = MindMap.prepareNativeAttachmentEdit(id);
        const original = atob(MindMap.readNativeExportChunk(0));
        MindMap.clearNativeExport();
        MindMap.appendNativeAttachmentEditChunk(btoa('Updated body content'));
        const result = MindMap.finishNativeAttachmentEdit();
        const updated = JSON.parse(MindMap.prepareJmmSave().content).nodes.find(n => n.id === id).attachment.content;
        return { metadata, original, result, updated: atob(updated) };
      }, inserted[0]);
      assert.deepEqual(native, { metadata: { filename: 'Body.txt', mimeType: 'text/plain', size: bodyBytes.length },
        original: bodyBytes.toString(), result: { updated: true }, updated: 'Updated body content' });
    } finally {
      await preview.close();
    }
  });

  test('native attachment results create body nodes at saved positions and Done restores the map', async () => {
    const preview = await browser.newPage({ viewport: { width: 820, height: 650 }, isMobile: true, hasTouch: true });
    const errors = [];
    preview.on('pageerror', error => errors.push(error.message));
    preview.setDefaultTimeout(8000);
    try {
      await preview.route(MAP_URL, async route => {
        const response = await route.fetch();
        const html = (await response.text())
          .replace("location.protocol === 'file:' && location.pathname === ANDROID_ASSET", 'true')
          .replace('location.href = `mindnote:${command}`;', 'window.attachmentPickerCommand = command;');
        await route.fulfill({ response, body: html });
      });
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Native picker', nodes: [
          { id: 7280, titleHtml: 'Root', x: 400, y: 375 },
          { id: 7281, parentId: 7280, titleHtml: 'Owner', x: 660, y: 570, bodyHtml: '<p>Text stays</p>', rolledUp: false, bodyW: 360, bodyH: 255 }
        ] });
        layoutHierarchical(nodes[0]);
        select(nodes[1]);
        panToNodeInstant(selected);
        openTiptapEditor(selected, 'body');
        setMaximized(true);
      });
      await preview.waitForFunction(() => document.getElementById('btnAddChild').parentNode === document.body);
      await preview.evaluate(() => setMaximized(false));
      const original = await preview.evaluate(() => ({ view: readJmmViewport(), size: [editingNode.el.offsetWidth, editingNode.el.querySelector('.body').offsetHeight], next: editingNode.el.nextSibling?.id }));
      assert.equal(original.next, 'btnAddChild');
      await preview.evaluate(() => setMaximized(true));
      await preview.waitForFunction(() => document.getElementById('btnAddChild').parentNode === document.body);

      const paragraph = preview.locator('#maxOverlay .node.editing .ProseMirror p').first();
      const caretX = await paragraph.evaluate(p => {
        p.parentElement.focus();
        window.getSelection().collapse(p.firstChild, 3);
        return window.getSelection().getRangeAt(0).getBoundingClientRect().left - p.closest('.body').getBoundingClientRect().left;
      });
      const returnPickerFile = name => preview.evaluate(filename => {
        window.getSelection().removeAllRanges();
        document.activeElement?.blur();
        const size = MindMap.appendNativeAttachmentChunk(btoa('file bytes'));
        const result = MindMap.finishNativeAttachment(filename, 'text/plain');
        MindMap.clearNativeAttachment();
        return { size, result };
      }, name);
      await preview.locator('#editPlus').tap();
      await preview.evaluate(() => window.getSelection().removeAllRanges());
      await preview.locator('#plusMenu').getByRole('button', { name: 'Attachment', exact: true }).tap();
      assert.equal(await preview.evaluate(() => window.attachmentPickerCommand), 'pick-attachment');
      assert.deepEqual(await returnPickerFile('Caret.txt'), { size: 10, result: { attached: true } });
      const caretNode = await preview.evaluate(() => [selected.x, selected._inBody, selected.parent.id]);
      assert.ok(Math.abs(caretNode[0] - caretX) <= 2);
      assert.deepEqual(caretNode.slice(1), [true, 7281]);

      const body = await preview.locator('#maxOverlay > .node.editing > .body > .body-content').boundingBox();
      const point = { x: Math.round(body.x + 225), y: Math.round(body.y + 145) };
      const touch = await preview.context().newCDPSession(preview);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      const option = preview.locator('.type-menu').getByRole('button', { name: 'Attachment', exact: true });
      await option.waitFor();
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await option.tap();
      assert.deepEqual(await returnPickerFile('Pressed.txt'), { size: 10, result: { attached: true } });
      const pressedNode = await preview.evaluate(() => [selected.x, selected.y, selected._inBody, selected.parent.id]);
      assert.ok(Math.abs(pressedNode[0] - 225) <= 2 && Math.abs(pressedNode[1] - 145) <= 2);
      assert.deepEqual(pressedNode.slice(2), [true, 7281]);
      assert.equal(await paragraph.textContent(), 'Text stays');

      await preview.locator('#tbDone').tap();
      assert.equal(await preview.locator('#maxOverlay').isVisible(), false);
      const after = await preview.evaluate(() => {
        const owner = nodes.find(node => node.id === 7281);
        return { view: readJmmViewport(), size: [owner.el.offsetWidth, owner.el.querySelector('.body').offsetHeight],
          parent: owner.el.parentElement.id, attachments: owner.children.filter(n => n._inBody).map(n => n.attachment.name) };
      });
      assert.equal(after.parent, 'content');
      assert.deepEqual(after.size, original.size);
      assert.equal(after.view.zoom, original.view.zoom);
      assert.ok(Math.abs(after.view.centerX - original.view.centerX) <= 1 && Math.abs(after.view.centerY - original.view.centerY) <= 1);
      assert.deepEqual(after.attachments, ['Caret.txt', 'Pressed.txt']);
      assert.deepEqual(errors, []);
    } finally {
      await preview.close();
    }
  });

  test('JMM restores the canvas and node settings from the Android layout snapshot', async () => {
    const device = { viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true };
    const before = await browser.newPage(device);
    const after = await browser.newPage(device);
    try {
      for (const client of [before, after]) {
        await client.addInitScript(() => {
          const getItem = Storage.prototype.getItem;
          const setItem = Storage.prototype.setItem;
          Storage.prototype.getItem = function(key) {
            if (key.startsWith('mindnote-layout-v1:')) throw new Error('Layout storage unavailable');
            return getItem.call(this, key);
          };
          Storage.prototype.setItem = function(key, value) {
            if (key.startsWith('mindnote-layout-v1:')) throw new Error('Layout storage unavailable');
            return setItem.call(this, key, value);
          };
        });
        await client.goto(MAP_URL);
      }
      const documentId = 'bbf70100-293c-4c71-812a-49cda268ee24';
      const source = {
        schemaVersion: 2, documentId, name: 'Viewport test',
        nodes: [
          { id: 10, titleHtml: 'Root', x: 0, y: 0 },
          {
            id: 20, parentId: 10, titleHtml: 'Task', x: 460, y: 530,
            bodyHtml: '<p>Draft</p>', rolledUp: false, folded: true, bodyW: 225, bodyH: 170
          },
          { id: 21, parentId: 20, titleHtml: 'Subtask', x: 660, y: 600 }
        ]
      };
      const snapshot = await before.evaluate(data => {
        loadJsonData(data);
        pinchScale = 1.2;
        content.style.transform = 'scale(1.2)';
        content.style.transformOrigin = '48px 70px';
        sizeContent();
        canvas.scrollTo(210, 140);
        return MindMap.rememberJmmLayout();
      }, source);
      assert.equal(snapshot.layout.viewport.zoom, 1.2);
      const updated = {
        ...source,
        nodes: [
          { id: 10, titleHtml: 'Root' },
          { id: 20, parentId: 10, titleHtml: 'Task updated', bodyHtml: '<p>Ready</p>' },
          { id: 21, parentId: 20, titleHtml: 'Subtask' }
        ]
      };
      for (const client of [before, after]) {
        if (client === after) {
          await client.evaluate(({ documentId, layout }) => MindMap.offerJmmLayout(documentId, layout), snapshot);
        }
        const picker = client.waitForEvent('filechooser');
        await client.locator('#tbBack').tap();
        await client.getByRole('button', { name: 'Import JMM' }).tap();
        await (await picker).setFiles({
          name: 'Viewport updated.jmm',
          mimeType: 'application/vnd.mindmap.jmm',
          buffer: Buffer.from(JSON.stringify(updated))
        });
        await client.getByText('Task updated', { exact: true }).waitFor();
        const restored = await client.evaluate(() => MindMap.rememberJmmLayout());
        assert.deepEqual(restored.layout.nodes, snapshot.layout.nodes);
        assert.equal(restored.layout.viewport.zoom, snapshot.layout.viewport.zoom);
        assert.ok(Math.abs(restored.layout.viewport.centerX - snapshot.layout.viewport.centerX) < 1);
        assert.ok(Math.abs(restored.layout.viewport.centerY - snapshot.layout.viewport.centerY) < 1);
        assert.equal(await client.getByText('Subtask', { exact: true }).count(), 0);
      }
    } finally {
      await before.close();
      await after.close();
    }
  });

  test('the font menu shows the size at the caret and for selected text', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: touch ? 360 : 1000, height: 720 }, isMobile: touch, hasTouch: touch
      });
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(() => {
          loadJsonData({ schemaVersion: 2, name: 'Font sizes', nodes: [
            { id: 8150, titleHtml: '<span style="font-size: 22px;">Large</span> small', x: 300, y: 350 }
          ] });
        });
        const title = preview.locator('.title').getByText('Large small', { exact: true });
        await title.dblclick();
        const editor = preview.locator('.title .ProseMirror[contenteditable="true"]');
        await editor.press('Home');
        await editor.press('ArrowRight');
        const press = selector => preview.locator(selector)[touch ? 'tap' : 'click']();
        const sizeRow = preview.getByRole('group', { name: 'Font size', exact: true });
        const shownSize = () => sizeRow.locator('.seg-label').innerText();
        await press('#styleBtn');
        assert.match(await shownSize(), /22 px/);

        await press('#styleMenu [data-font-size="18"]');
        assert.match(await shownSize(), /18 px/);
        assert.equal(await sizeRow.getByRole('button', { name: '18 px' }).getAttribute('aria-pressed'), 'true');

        await editor.press('Home');
        await editor.press('Shift+End');
        await sizeRow.getByText('Mixed', { exact: true }).waitFor();
        assert.match(await shownSize(), /Mixed/);
        assert.equal(await sizeRow.locator('[aria-pressed="true"]').count(), 0);
        await press('#styleMenu [data-font-size="14"]');
        assert.match(await shownSize(), /14 px/);
        assert.equal(await preview.evaluate(() => getSelection().toString()), 'Large small');
      } finally {
        await preview.close();
      }
    }
  });

  test('edit toolbar formats selected text and saves it in JMM', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: touch ? 393 : 1200, height: 800 }, isMobile: touch, hasTouch: touch
      });
      preview.setDefaultTimeout(6000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => worldStack.length === 1);
        const title = preview.locator('.title').getByText('Project Alpha', { exact: true });
        await title.click();
        await preview.locator('.node').filter({ has: title }).locator('.rollup').click();
        await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
        const body = preview.locator('#maxOverlay .body-content');
        await body.dblclick({ position: { x: 24, y: 24 } });
        const editor = body.locator('.ProseMirror[contenteditable="true"]');
        await editor.waitFor();
        await preview.keyboard.type('Format me');
        await preview.keyboard.press('Home');
        await preview.keyboard.press('Shift+End');
        const press = selector => preview.locator(selector)[touch ? 'tap' : 'click']();
        for (const command of ['bold', 'italic', 'underline']) {
          const selector = `#editBar [data-cmd="${command}"]`;
          await press(selector);
          assert.equal(await preview.locator(selector).getAttribute('aria-pressed'), 'true');
        }
        await press('#styleBtn');
        await press('#styleMenu [data-style="h2"]');
        await press('#styleMenu [data-font="serif"]');
        for (const size of [12, 14, 18, 24]) {
          const sizeButton = `#styleMenu [data-font-size="${size}"]`;
          await press(sizeButton);
          assert.equal(await preview.locator(sizeButton).getAttribute('aria-pressed'), 'true');
          assert.equal(await preview.evaluate(() => {
            const node = getSelection().anchorNode;
            return getComputedStyle(node.nodeType === Node.TEXT_NODE ? node.parentElement : node).fontSize;
          }), `${size}px`);
        }
        await press('#styleMenu [data-color="#e53935"]');
        await press('#styleMenu [data-align="center"]');
        assert.equal(await preview.evaluate(() => getSelection().toString()), 'Format me');

        await press('#editBar [data-cmd="createLink"]');
        await preview.locator('#linkUrl').fill('https://example.com/notes');
        await press('#linkOk');
        const link = editor.locator('h2 a');
        assert.equal(await link.textContent(), 'Format me');
        if (!touch) {
          await press('#tbUndo');
          assert.equal(await link.count(), 0);
          await press('#tbRedo');
          await link.waitFor();
        }
        await press('#tbDone');
        const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
        await preview.evaluate(map => loadJsonData(map), saved);
        const restored = preview.locator('.body-content h2 a');
        assert.equal(await restored.getAttribute('href'), 'https://example.com/notes');
        assert.deepEqual(await restored.evaluate(el => {
          const styling = getComputedStyle(el.parentElement);
          return [styling.fontWeight, styling.fontStyle, styling.textDecorationLine,
            styling.fontFamily, styling.fontSize, styling.color, styling.textAlign];
        }), ['700', 'italic', 'underline', 'serif', '24px', 'rgb(229, 57, 53)', 'center']);
      } finally {
        await preview.close();
      }
    }
  });

  test('the offline Emoji picker inserts at the text selection and survives JMM reopen', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        offline: true, viewport: { width: touch ? 360 : 1000, height: 720 }, isMobile: touch, hasTouch: touch
      });
      preview.setDefaultTimeout(8000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => initComplete);
        await preview.evaluate(() => loadJsonData({ schemaVersion: 2, name: 'Emoji test', nodes: [
          { id: 8151, titleHtml: 'Before remove after', bodyHtml: '<p>Keep <strong>bold</strong> formatting.</p>' }
        ] }));
        const press = locator => locator[touch ? 'tap' : 'click']();
        const tool = preview.getByRole('button', { name: 'Emoji', exact: true });
        const picker = preview.getByRole('dialog', { name: 'Emoji picker' });
        const search = picker.getByRole('searchbox', { name: 'Search emoji' });

        await preview.getByText('Before remove after', { exact: true }).dblclick();
        const title = preview.locator('.title .ProseMirror');
        await title.evaluate(element => {
          const text = element.firstChild;
          getSelection().setBaseAndExtent(text, 7, text, 13);
        });
        await press(tool);
        await search.fill('does not exist');
        await picker.getByText('No matching emoji.').waitFor();
        await search.press('Escape');
        await picker.waitFor({ state: 'hidden' });
        assert.equal(await preview.evaluate(() => getSelection().toString()), 'remove');
        await press(tool);
        await search.fill('thumbs up');
        await press(picker.getByRole('button', { name: 'Thumbs up', exact: true }));
        assert.equal(await title.textContent(), 'Before 👍 after');
        assert.equal(await tool.getAttribute('aria-expanded'), 'false');
        await press(preview.locator('#tbUndo'));
        assert.equal(await title.textContent(), 'Before remove after');
        await press(preview.locator('#tbRedo'));
        assert.equal(await title.textContent(), 'Before 👍 after');
        await press(preview.locator('#tbDone'));

        await preview.evaluate(() => {
          nodes[0].setRolled(false, { animate: false });
          setMaximized(true, nodes[0]);
          openTiptapEditor(nodes[0], 'body');
        });
        const bold = preview.locator('#maxOverlay .ProseMirror strong');
        await preview.waitForFunction(() => editingField === 'body' && tiptapEditor?.view.dom === document.activeElement);
        await bold.evaluate(element => getSelection().collapse(element.firstChild, 2));
        await tool.press('Enter');
        assert.equal(await search.evaluate(element => element === document.activeElement), true);
        await search.fill('red heart');
        await search.press('Enter');
        await picker.waitFor({ state: 'hidden' });
        assert.equal(await bold.textContent(), 'bo❤️ld');
        await press(preview.locator('#tbDone'));
        await preview.evaluate(() => { if (editorMaximized) setMaximized(false); });

        const saved = await downloadMapArchive(preview);
        const bytes = await readFile(await saved.path());
        await preview.evaluate(encoded => {
          MindMap.beginNativeJmm();
          MindMap.appendNativeJmmChunk(encoded);
          MindMap.stageNativeJmm('Emoji test.jmm');
          if (!MindMap.openNativeJmm(null).opened) throw new Error('Emoji test JMM did not reopen');
        }, bytes.toString('base64'));
        assert.equal(await preview.locator('.title').getByText('Before 👍 after', { exact: true }).count(), 1);
        assert.match(await preview.evaluate(() => nodes[0].bodyHtml), /<strong>bo❤️ld<\/strong>/);
      } finally {
        await preview.close();
      }
    }
  });

  test('recent emojis keep their order across an offline browser restart', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'mindnote-recent-emoji-'));
    let context;
    async function openPicker(title) {
      context = await chromium.launchPersistentContext(profile, { offline: true });
      const page = await context.newPage();
      await page.goto(MAP_URL);
      await page.waitForFunction(() => initComplete);
      await page.evaluate(titleHtml => {
        loadJsonData({ schemaVersion: 2, name: titleHtml, nodes: [{ id: 8152, titleHtml }] });
        openTiptapEditor(nodes[0], 'title');
      }, title);
      const tool = page.getByRole('button', { name: 'Emoji', exact: true });
      await tool.click();
      return {
        tool,
        picker: page.getByRole('dialog', { name: 'Emoji picker' })
      };
    }

    try {
      const { tool, picker } = await openPicker('Practice note');
      const recent = picker.getByRole('region', { name: 'Recently used' });
      const search = picker.getByRole('searchbox', { name: 'Search emoji' });
      assert.equal(await recent.count(), 0);
      const project = picker.getByRole('region', { name: 'Project management' });
      assert.equal(await project.getByRole('button', { name: 'Milestone', exact: true }).textContent(), '📍');
      assert.equal(await picker.getByRole('region', { name: 'Science and research' }).count(), 1);
      assert.equal(await picker.getByRole('region', { name: 'Communication and meetings' }).count(), 1);
      assert.equal(await picker.getByRole('region', { name: 'Travel and places' }).count(), 1);
      for (const name of ['Thumbs up', 'Red heart', 'Rocket', 'Star', 'Check mark', 'Light bulb idea', 'Blocked', 'Party popper']) {
        await search.fill(name);
        assert.equal(await recent.count(), 0);
        await picker.getByRole('button', { name, exact: true }).click();
        await tool.click();
      }
      assert.equal(await picker.locator('.emoji-group').first().getAttribute('aria-label'), 'Recently used');
      assert.deepEqual(await recent.getByRole('button').allTextContents(), ['🎉', '🚧', '💡', '✅', '⭐', '🚀', '❤️']);
      await recent.getByRole('button', { name: 'Red heart', exact: true }).click();
      await tool.click();
      const expected = ['❤️', '🎉', '🚧', '💡', '✅', '⭐', '🚀'];
      assert.deepEqual(await recent.getByRole('button').allTextContents(), expected);

      await context.close();
      context = null;
      const reopened = await openPicker('Another note');
      const restored = reopened.picker.getByRole('region', { name: 'Recently used' });
      assert.equal(await reopened.picker.locator('.emoji-group').first().getAttribute('aria-label'), 'Recently used');
      assert.deepEqual(await restored.getByRole('button').allTextContents(), expected);
    } finally {
      await context?.close();
      await rm(profile, { recursive: true, force: true });
    }
  });

  test('clicks and taps below a table place the caret at the end of the note', async () => {
    for (const touch of [false, true]) {
      const preview = await browser.newPage({
        viewport: { width: touch ? 393 : 1200, height: 800 }, isMobile: touch, hasTouch: touch
      });
      preview.setDefaultTimeout(6000);
      try {
        await preview.goto(MAP_URL);
        await preview.waitForFunction(() => worldStack.length === 1);
        const title = preview.locator('.title').getByText('Expenses', { exact: true });
        await title.click();
        await preview.locator('.node').filter({ has: title }).locator('.rollup').click();
        await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
        const body = preview.locator('#maxOverlay .body-content');
        await body.dblclick({ position: { x: 24, y: 20 } });
        const editor = body.locator('.ProseMirror[contenteditable="true"]');
        const paragraph = editor.locator(':scope > p');
        await paragraph.waitFor();
        const table = editor.locator('table');
        const tableText = await table.textContent();
        const bounds = await body.boundingBox();
        const placeCaret = x => body[touch ? 'tap' : 'click']({ position: { x, y: bounds.height - 24 } });

        await placeCaret(bounds.width - 25);
        await preview.keyboard.type('Added after the table');
        await placeCaret(3);
        await preview.keyboard.type(' and kept typing.');
        assert.equal(await paragraph.textContent(), 'Added after the table and kept typing.');
        assert.equal(await table.textContent(), tableText);
        await preview.getByRole('button', { name: 'Done', exact: true }).click();
        const bodyHtml = await preview.evaluate(() => {
          const map = JSON.parse(MindMap.prepareJmmSave().content);
          return map.nodes.find(node => node.text === 'Expenses').bodyHtml;
        });
        assert.match(bodyHtml, /<\/table><p>Added after the table and kept typing\.<\/p>$/);
      } finally {
        await preview.close();
      }
    }
  });

  test('touch image grips resize and clip each edge across a JMM round trip', async () => {
    const preview = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    preview.setDefaultTimeout(6000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGO0WNzOwMAAAAapAWQdNkvYAAAAAElFTkSuQmCC';
      await preview.evaluate(src => {
        loadJsonData({ schemaVersion: 2, name: 'Image handle', nodes: [{
          id: 780, titleHtml: 'Image and table', rolledUp: false, bodyW: 270, bodyH: 250,
          bodyHtml: '<table><tbody><tr><td style="background-color:#43a047">Coffee</td><td>4.50</td></tr></tbody></table>'
            + `<p><img src="${src}" width="200" height="100"></p>`
        }] });
        select(nodes[0]);
      }, imageUrl);
      const openEditor = async () => {
        await preview.getByRole('button', { name: 'Maximize', exact: true }).tap();
        const body = preview.locator('#maxOverlay .body-content');
        await body.dblclick({ position: { x: 24, y: 22 } });
        return body.locator('.ProseMirror[contenteditable="true"]');
      };
      let editor = await openEditor();
      await editor.locator('img').tap();
      const touch = await preview.context().newCDPSession(preview);
      const drag = async (label, dx, dy) => {
        const handle = preview.getByRole('button', { name: label, exact: true });
        await handle.waitFor();
        const bounds = await handle.boundingBox();
        const x = Math.round(bounds.x + bounds.width / 2);
        const y = Math.round(bounds.y + bounds.height / 2);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      const size = locator => locator.evaluate(element => [element.offsetWidth, element.offsetHeight]);
      const offset = () => editor.locator('img').evaluate(img => [img.style.left, img.style.top]);
      await drag('Resize image', -48, -24);
      assert.deepEqual(await size(editor.locator('img')), [152, 76]);
      await drag('Clip left edge', 22, 6);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [130, 76]);
      await drag('Clip top edge', 6, 12);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [130, 64]);
      await drag('Clip right edge', -26, 6);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [104, 64]);
      await drag('Clip bottom edge', 6, -12);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [104, 52]);
      assert.deepEqual(await offset(), ['-22px', '-12px']);

      await preview.getByRole('button', { name: 'Done', exact: true }).tap();
      const saved = await preview.evaluate(() => JSON.parse(MindMap.prepareJmmSave().content));
      assert.doesNotMatch(saved.nodes[0].bodyHtml, /noteImageHandle|noteImageControls|noteImageClip/);
      await preview.evaluate(data => { loadJsonData(data); select(nodes[0]); }, saved);
      editor = await openEditor();
      assert.deepEqual(await size(editor.locator('img')), [152, 76]);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [104, 52]);
      assert.deepEqual(await offset(), ['-22px', '-12px']);
      assert.equal(await editor.locator('img').getAttribute('src'), imageUrl);
      const cells = editor.locator('table td');
      assert.deepEqual(await cells.allTextContents(), ['Coffee', '4.50']);
      assert.equal(await cells.first().evaluate(cell => cell.style.backgroundColor), 'rgb(67, 160, 71)');
      await editor.locator('.note-image-clip').tap({ position: { x: 20, y: 20 } });
      await drag('Clip left edge', -22, 0);
      await drag('Clip top edge', 0, -12);
      assert.deepEqual(await offset(), ['', '']);
      await drag('Clip right edge', 26, 0);
      assert.deepEqual(await size(editor.locator('.note-image-clip')), [152, 64]);
      await drag('Clip bottom edge', 0, 12);
      assert.equal(await editor.locator('.note-image-clip').count(), 0);
      assert.deepEqual(await size(editor.locator('img')), [152, 76]);
    } finally {
      await preview.close();
    }
  });

  test('full-screen typed tables keep their column widths before and during editing', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    preview.setDefaultTimeout(6000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      const title = preview.locator('.title').getByText('Expenses', { exact: true });
      const note = preview.locator('.node').filter({ has: title });
      await title.click();
      await note.locator('.rollup').click();
      const table = note.locator('.body-content table');
      await table.waitFor();
      await note.evaluate(el => Promise.allSettled(el.getAnimations({ subtree: true }).map(animation => animation.finished)));
      const widths = async locator => {
        const deadline = Date.now() + 4000;
        do {
          const values = await locator.evaluate(el => [el.offsetWidth, ...[...el.rows[0].cells].map(cell => cell.offsetWidth)]);
          if (values.every(value => value > 0)) return values;
          await preview.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        } while (Date.now() < deadline);
        assert.fail('The table did not reach a measurable width');
      };
      const original = await widths(table);
      await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
      const overlay = preview.locator('#maxOverlay.open');
      await overlay.waitFor();
      assert.deepEqual(await widths(table), original, 'after opening full-screen');
      await preview.setViewportSize({ width: 650, height: 660 });
      assert.deepEqual(await widths(table), original, 'after resizing the full-screen viewport');

      await overlay.locator('.body-content').dblclick({ position: { x: 25, y: 25 } });
      const editorTable = overlay.locator('.ProseMirror[contenteditable="true"] table');
      assert.deepEqual(await widths(editorTable), original, 'after entering edit mode');
      await preview.getByRole('button', { name: 'Done', exact: true }).click();
      await overlay.waitFor({ state: 'hidden' });
      assert.deepEqual(await widths(table), original, 'after closing the editor');
    } finally {
      await preview.close();
    }
  });

  test('full-screen breadcrumbs follow the toolbar height', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    preview.setDefaultTimeout(6000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      const title = preview.locator('.title').getByText('Project Alpha', { exact: true });
      await title.click();
      await preview.locator('.node').filter({ has: title }).locator('.rollup').click();
      await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
      const overlay = preview.locator('#maxOverlay.open');
      await overlay.locator('.body-content').dblclick({ position: { x: 20, y: 20 } });
      await overlay.locator('.ProseMirror[contenteditable="true"]').waitFor();

      // Model a desktop scrollbar changing the toolbar's rendered height.
      await preview.addStyleTag({ content: '#editBar { padding-bottom: 19px }' });
      const breadcrumb = preview.getByRole('navigation', { name: 'Breadcrumb' });
      await preview.waitForFunction(() => {
        const toolbar = document.getElementById('editBar').getBoundingClientRect();
        const trail = document.getElementById('breadcrumbBar').getBoundingClientRect();
        const editor = document.getElementById('maxOverlay').getBoundingClientRect();
        return trail.top === toolbar.bottom && editor.top === trail.bottom;
      });
      await breadcrumb.getByRole('button', { name: 'MindMap Demo', exact: true }).click();
      await overlay.waitFor({ state: 'hidden' });
      await breadcrumb.waitFor({ state: 'hidden' });
      await preview.locator('#canvas').waitFor({ state: 'visible' });
    } finally {
      await preview.close();
    }
  });

  // === Live Formulas ===
  test('full-screen formula editing preserves the map body width', async () => {
    const formulaPage = await browser.newPage({ viewport: { width: 393, height: 873 }, isMobile: true, hasTouch: true });
    formulaPage.setDefaultTimeout(6000);
    try {
      await formulaPage.goto(MAP_URL);
      const project = formulaPage.locator('.node').filter({ hasText: 'Formula width' });
      const measureWidth = () => project.evaluate(el => [el.offsetWidth, el.querySelector('.body').offsetWidth]);
      for (const width of [230, 640]) {
        await formulaPage.evaluate(bodyW => {
          loadJsonData({
            schemaVersion: 2,
            name: 'Formula width test',
            nodes: [{
              id: 4100, titleHtml: 'Formula width', bodyW, bodyH: 145, rolledUp: false,
              bodyHtml: '<p>Budget <span class="formula-value" data-formula="=SUM(3,5)" data-formula-value="8">8</span></p>'
            }]
          });
          select(nodes[0]);
        }, width);
        assert.deepEqual(await measureWidth(), [width, width]);
        await formulaPage.getByRole('button', { name: 'Maximize', exact: true }).tap();
        const body = formulaPage.locator('#maxOverlay .node.maximized > .body > .body-content');
        await body.tap({ position: { x: 22, y: 28 } });
        await body.dblclick({ position: { x: 22, y: 28 } });
        const editor = body.locator('.ProseMirror[contenteditable="true"]');
        await editor.press('Control+a');
        await formulaPage.keyboard.type('Budget =SUM(3,6) ');
        await formulaPage.getByRole('button', { name: 'Done', exact: true }).tap();
        await formulaPage.locator('#maxOverlay.open').waitFor({ state: 'hidden' });
        assert.deepEqual(await measureWidth(), [width, width]);

        await formulaPage.evaluate(() => {
          select(null);
          layoutHierarchical(nodes[0]);
          layoutHierarchical(nodes[0]);
        });
        assert.deepEqual(await measureWidth(), [width, width]);
        const savedWidth = await formulaPage.evaluate(() => MindMap.rememberJmmLayout().layout.nodes[4100].bodyW);
        assert.equal(savedWidth, width);
        assert.equal(await project.locator('.formula-value').innerText(), '9');
      }
    } finally {
      await formulaPage.close();
    }
  });

  test('formula completions accept Enter and FORMAT guidance returns when editing a value', async () => {
    const mapPage = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    try {
      await mapPage.goto(MAP_URL);
      await mapPage.waitForFunction(() => initComplete);
      await mapPage.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Formula help', nodes: [
          { id: 4154, titleHtml: 'Formula note', bodyHtml: '<p>Result </p>', rolledUp: false, bodyW: 380, bodyH: 250 },
          { id: 4155, parentId: 4154, titleHtml: '3.5', name: 'amount1' },
          { id: 4156, parentId: 4154, titleHtml: '7', name: 'amount2' }
        ] });
        select(nodes[0]);
        panToNodeInstant(nodes[0]);
        openTiptapEditor(nodes[0], 'body');
      });
      const edit = mapPage.locator('.node.editing .ProseMirror');
      await edit.press('End');
      await mapPage.keyboard.type('=FOR');
      await mapPage.locator('.formula-autocomplete').getByText('FORMAT', { exact: true }).waitFor();
      await mapPage.keyboard.press('Enter');
      assert.equal(await edit.locator('.formula-editing').textContent(), '=FORMAT(');
      const help = mapPage.locator('.formula-format-help');
      assert.match(await help.textContent(), /zero-pad to four digits/);
      const examples = await help.locator('code').allTextContents();
      assert.ok(examples.includes('=FORMAT("{item}: ${price:.2f}", {item: "Coffee", price: 3.5})'));
      assert.ok(examples.includes('=FORMAT("Total: {total:.2f}", {total: $amount})'));
      await mapPage.keyboard.type('"{:.2f}",$amount');
      await mapPage.locator('.formula-autocomplete').getByText('$amount2', { exact: true }).waitFor();
      await mapPage.keyboard.press('ArrowDown');
      await mapPage.keyboard.press('ArrowDown');
      await mapPage.keyboard.press('ArrowUp');
      await mapPage.keyboard.press('Enter');
      assert.equal(await edit.locator('.formula-editing').textContent(), '=FORMAT("{:.2f}",$amount2');
      const beforeEnter = await edit.innerHTML();
      await mapPage.keyboard.press('Enter');
      assert.equal(await edit.innerHTML(), beforeEnter);
      await mapPage.keyboard.type(') ');
      const value = edit.locator('.formula-value');
      assert.equal(await value.textContent(), '7.00');
      await value.hover();
      assert.equal(await mapPage.locator('.tooltip.formula-source').textContent(), '=FORMAT("{:.2f}",$amount2)');
      await mapPage.mouse.move(4, 4);
      const stylus = await mapPage.context().newCDPSession(mapPage);
      const box = await value.boundingBox();
      await stylus.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', pointerType: 'pen', x: box.x + box.width / 2, y: box.y + box.height / 2
      });
      assert.equal(await mapPage.locator('.tooltip.formula-source').textContent(), '=FORMAT("{:.2f}",$amount2)');
      await value.click();
      await help.waitFor();
      assert.match(await edit.locator('.formula-editing').textContent(), /FORMAT/);
    } finally {
      await mapPage.close();
    }
  });

  test('Enter guards formulas and deleting a formula allows typing another', async () => {
    const preview = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    preview.setDefaultTimeout(6000);
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => worldStack.length === 1);
      const title = preview.locator('.title').getByText('Project Alpha', { exact: true });
      await title.click();
      await preview.locator('.node').filter({ has: title }).locator('.rollup').click();
      await preview.getByRole('button', { name: 'Maximize', exact: true }).click();
      const body = preview.locator('#maxOverlay .body-content');
      await body.dblclick({ position: { x: 24, y: 24 } });
      const editor = body.locator('.ProseMirror[contenteditable="true"]');
      await editor.waitFor();
      await preview.keyboard.type('Text =SU');
      await preview.locator('.formula-autocomplete').waitFor();
      const formula = editor.locator('.formula-editing');
      await preview.keyboard.press('Tab');
      assert.equal(await formula.textContent(), '=SUM(');
      await preview.keyboard.type('1,3)');
      await preview.keyboard.press('ArrowLeft');
      const caret = () => formula.evaluate(span => {
        const selection = window.getSelection();
        return [span.contains(selection.anchorNode), selection.anchorOffset, selection.isCollapsed];
      });
      const originalCaret = await caret();
      await preview.keyboard.press('Enter');
      await preview.keyboard.press('Shift+Enter');
      assert.equal(await formula.textContent(), '=SUM(1,3)');
      assert.deepEqual(await caret(), originalCaret);

      await preview.keyboard.press('ArrowRight');
      await preview.keyboard.press('Enter');
      await preview.keyboard.type('Next line');
      const value = editor.locator('.formula-value');
      assert.equal(await value.textContent(), '4');
      assert.equal(await value.getAttribute('data-formula'), '=SUM(1,3)');
      const nextLine = editor.locator('p').getByText('Next line', { exact: true });
      await nextLine.waitFor();
      assert.equal(await nextLine.locator('.formula-value, .formula-editing').count(), 0);
      assert.equal(await formula.count(), 0);

      await preview.keyboard.press('Enter');
      await preview.keyboard.type('=SUM(2,5)');
      await preview.keyboard.press('ArrowLeft');
      const interiorCaret = await caret();
      const blocked = await editor.evaluate(el => !el.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertParagraph', bubbles: true, cancelable: true
      })));
      assert.ok(blocked);
      assert.deepEqual(await caret(), interiorCaret);
      await preview.keyboard.press('Control+a');
      await preview.keyboard.press('Backspace');
      assert.equal(await formula.count(), 0);
      await preview.keyboard.type('=SUM(4,5)');
      assert.equal(await formula.textContent(), '=SUM(4,5)');
      assert.equal(await formula.evaluate(span => span.parentElement.tagName), 'P');
      await preview.keyboard.press('Enter');
      assert.equal(await value.textContent(), '9');
      assert.equal(await formula.count(), 0);
    } finally {
      await preview.close();
    }
  });

  test('space after a formula stays in the note body', async () => {
    const formulaPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    formulaPage.setDefaultTimeout(5000);
    try {
      await formulaPage.goto(MAP_URL);
      const title = formulaPage.locator('.title').filter({ hasText: 'Project Alpha' });
      const project = formulaPage.locator('.node').filter({ has: title });
      await title.click();
      await project.locator('.rollup').click();
      await formulaPage.getByRole('button', { name: 'Maximize', exact: true }).click();
      const body = formulaPage.locator('#maxOverlay .node.maximized .body-content');
      await body.dblclick({ position: { x: 24, y: 20 } });
      const editor = body.locator('.ProseMirror[contenteditable="true"]');
      await editor.waitFor();

      await formulaPage.keyboard.type('Text = SUM(1,3)');
      await formulaPage.keyboard.press('Space');
      const value = editor.locator('.formula-value');
      const hasSeparator = await value.evaluate(span => {
        const after = span.nextSibling;
        const caret = window.getSelection();
        return span.textContent === '4' && span.dataset.formula === '= SUM(1,3)'
          && after?.nodeType === Node.TEXT_NODE && after.data === ' '
          && caret.anchorNode === after && caret.anchorOffset === 1;
      }, undefined, { timeout: 5000 });
      if (!hasSeparator) throw new Error('formula did not leave a plain space at the caret');

      await formulaPage.keyboard.type('after');
      const followingText = await value.evaluate(span => span.nextSibling?.textContent);
      if (followingText !== ' after') throw new Error('text was not inserted after the space');

      await formulaPage.keyboard.type(' =SUM(2,5) ');
      await formulaPage.getByRole('button', { name: 'Done', exact: true }).click();
      const restoredBody = project.locator('.body-content');
      await restoredBody.dblclick({ position: { x: 24, y: 20 } });
      const restoredValue = restoredBody.locator('.ProseMirror[contenteditable="true"] .formula-value').last();
      const reopened = await restoredValue.evaluate(span => ({
        value: span.textContent,
        after: span.nextSibling?.textContent
      }));
      if (reopened.value !== '7' || reopened.after !== ' ') {
        throw new Error('reopened formula or space changed: ' + JSON.stringify(reopened));
      }
    } finally {
      await formulaPage.close();
    }
  });

  test('a space before a formula and clipboard edits preserve the formula span', async () => {
    const preview = await browser.newPage();
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => {
        loadJsonData({ schemaVersion: 2, name: 'Formula clipboard', nodes: [{
          id: 4154, titleHtml: 'Formula note', rolledUp: false, bodyW: 380, bodyH: 250,
          bodyHtml: '<p>First =SUM(1,3)</p><p>Second </p>'
        }] });
        openTiptapEditor(nodes[0], 'body');
      });
      const editor = preview.locator('.node.editing .ProseMirror');
      const value = editor.locator('.formula-value').first();
      const edit = editor.locator('.formula-editing');
      await value.click();
      await edit.evaluate(span => window.getSelection().collapse(span.firstChild, 0));
      await preview.keyboard.press('Space');
      assert.deepEqual(await value.evaluate(span => {
        const caret = window.getSelection();
        return [span.dataset.formula, span.textContent, span.previousSibling.data,
          caret.anchorNode === span.previousSibling, caret.anchorOffset];
      }), ['=SUM(1,3)', '4', ' ', true, 1]);
      await preview.keyboard.type('before ');
      assert.equal(await value.evaluate(span => span.previousSibling.data.replaceAll('\u00a0', ' ')), ' before ');
      await value.click();

      const clipboard = (locator, type, start, end, content = {}) => locator.evaluate((span, { type, start, end, content }) => {
        const range = document.createRange();
        range.setStart(span.firstChild, start);
        range.setEnd(span.firstChild, end);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const data = new DataTransfer();
        for (const [format, text] of Object.entries(content)) data.setData(format, text);
        const event = new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true });
        span.dispatchEvent(event);
        return { handled: event.defaultPrevented, text: data.getData('text/plain'), active: span.className };
      }, { type, start, end, content });
      assert.deepEqual(await clipboard(edit, 'copy', 0, 9), {
        handled: true, text: '=SUM(1,3)', active: 'formula-editing'
      });
      assert.equal((await clipboard(edit, 'cut', 5, 6)).text, '1');
      assert.equal(await edit.textContent(), '=SUM(,3)');
      await clipboard(edit, 'paste', 5, 5, { 'text/html': '<b>2</b>' });
      assert.equal(await edit.innerHTML(), '=SUM(2,3)');
      await preview.keyboard.press('End');
      await preview.keyboard.press('Space');

      await editor.locator('p').nth(1).evaluate(paragraph => window.getSelection().collapse(paragraph.firstChild, paragraph.firstChild.length));
      await preview.keyboard.type('=');
      await clipboard(edit, 'paste', 1, 1, { 'text/plain': '=SUM(1,3)' });
      assert.equal(await edit.textContent(), '=SUM(1,3)');
      assert.equal((await clipboard(edit, 'cut', 0, 9)).text, '=SUM(1,3)');
      assert.equal(await edit.textContent(), '=');
      await clipboard(edit, 'paste', 1, 1, { 'text/plain': '=SUM(1,3)' });
      await preview.keyboard.press('Space');
      assert.deepEqual(await editor.locator('.formula-value').allTextContents(), ['5', '4']);
    } finally {
      await preview.close();
    }
  });

  // === Date Functions ===
  test('TODAY returns date', async () => {
    const r = await page.evaluate(() => evalFormula('TODAY()', {}));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r)) throw new Error('bad date: ' + r);
  });
  test('YEAR returns number', async () => {
    const r = await page.evaluate(() => evalFormula('YEAR()', {}));
    if (r < 2024) throw new Error('bad year: ' + r);
  });
  test('DATEDIF calculates days', async () => {
    const r = await page.evaluate(() => evalFormula('DATEDIF("2024-01-01", "2024-01-11")', {}));
    if (+r !== 10) throw new Error('expected 10, got ' + r);
  });

  test('Date formulas handle UTC defaults, calendar rollovers, and typed comparisons', async () => {
    const preview = await browser.newPage({ offline: true, timezoneId: 'America/Los_Angeles' });
    try {
      await preview.clock.setFixedTime(new Date('2026-12-30T00:05:42Z'));
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      const cases = [
        ['TODAY()', '2026-12-30'],
        ['NOW()', '2026-12-30 00:05'],
        ['DATE(26, 12, 30)', '0026-12-30'],
        ['[YEAR(), MONTH(), DAYOFMONTH(), DAYOFWEEK(), DAY()]', [2026, 12, 30, 4, 30]],
        ['[NEXTDAY(), PREVDAY(), NEXTMONTH(), PREVMONTH(), NEXTYEAR(), PREVYEAR()]',
          ['2026-12-31', '2026-12-29', '2027-01-30', '2026-11-30', '2027-12-30', '2025-12-30']],
        ['NEXTDAY(2)', '2027-01-01'],
        ['NEXTDAY(NOW(), 2)', '2027-01-01 00:05'],
        ['NEXTDAY(DATE(2026,12,30), 0)', '2026-12-30'],
        ['NEXTDAY(DATE(2024,3,9), 2)', '2024-03-11'],
        ['NEXTMONTH(DATE(2024,1,31))', '2024-02-29'],
        ['NEXTMONTH(DATE(2024,1,31), 2)', '2024-03-31'],
        ['PREVMONTH(DATE(2026,3,31))', '2026-02-28'],
        ['NEXTYEAR(DATE(2024,2,29))', '2025-02-28'],
        ['PREVYEAR(DATE(2024,2,29))', '2023-02-28'],
        ['DAYOFWEEK(DATE(2026, 12, 27))', 1],
        ['DAYOFWEEK(DATE(2026, 12, 28))', 2],
        ['DAYOFWEEK(DATE(2026, 12, 26))', 7],
        ['DAYOFWEEK(DATE(2026, 12, 27), "Monday")', 7],
        ['DAYOFWEEK(DATE(2026, 12, 28), 2)', 1],
        ['DAYOFWEEK(TODAY(), " wEdNeSdAy ")', 1],
        ['DAYOFWEEK(TODAY(), 7)', 5],
        ['DAYOFWEEK(TODAY(), "Weekend")', '#ERR'],
        ['DAYOFWEEK(TODAY(), 0)', '#ERR'],
        ['DAYOFWEEK(TODAY(), 2.5)', '#ERR'],
        ['DAYOFWEEK(TODAY(), 8)', '#ERR'],
        ['WEEKOFYEAR()', 53],
        ['WEEKOFYEAR(DATE(2027, 1, 1))', 1],
        ['WEEKOFYEAR("2027-01-03T00:01Z")', 2],
        ['WEEKOFYEAR(DATE(2027, 1, 3), "Monday")', 1],
        ['WEEKOFYEAR(DATE(2027, 1, 4), 2)', 2],
        ['WEEKOFYEAR(DATE(2027, 1, 2), 7)', 2],
        ['WEEKOFYEAR(DATE(2000, 12, 31))', 54],
        ['WEEKOFYEAR(TODAY(), "Weekend")', '#ERR'],
        ['DATEDIFF("2026-12-31T23:59Z", "2027-01-01T00:01Z")', 1],
        ['DATEDIFF("2027-01-01", "2026-12-30")', -2],
        ['DATEDIF("2026-12-31T23:59Z", "2027-01-01T00:01Z")', 0],
        ['DATEADD("2026-01-01", -1)', '2025-12-31'],
        ['DATE(2026, 12, 30) === TODAY()', true],
        ['EQ(DATE(2026, 12, 30), TODAY())', true],
        ['NEXTDAY() > TODAY()', true],
        ['UNIQUE(SORT([NEXTDAY(), TODAY(), DATE(2026, 12, 30)]))', ['2026-12-30', '2026-12-31']],
        ['FILTER([TODAY(), PREVDAY(), NEXTDAY()], $_ >= TODAY())', ['2026-12-30', '2026-12-31']],
        ['JOIN([[TODAY(), "Start"]], [[DATE(2026,12,30), "Due"]], 1, 1)',
          [['2026-12-30', 'Start', '2026-12-30', 'Due']]],
        ['DATE(2026, 2, 29)', '#NUM'],
        ['NEXTDAY("2026-02-30")', '#ERR'],
        ['NEXTDAY(TODAY(), -1)', '#NUM'],
        ['PREVMONTH(TODAY(), 2)', '#ERR'],
        ['NEXTYEAR(DATE(9999, 1, 1))', '#NUM']
      ];
      assert.deepEqual(await preview.evaluate(expressions =>
        expressions.map(expression => evalFormula(expression, {})), cases.map(([expression]) => expression)),
      cases.map(([, expected]) => expected));
      const diagnostic = await preview.evaluate(() => {
        const expression = 'DATE(2026, 2, 29)';
        const issue = createFormulaEvaluator({}).diagnose(expression);
        return [expression.slice(issue.range.start, issue.range.end), issue.message];
      });
      assert.equal(diagnostic[0], '29');
      assert.match(diagnostic[1], /month does not have this day/);
    } finally {
      await preview.close();
    }
  });

  test('Date variables evaluate in pills and tables and survive a JMM round trip', async () => {
    const preview = await browser.newPage({ offline: true, viewport: { width: 1100, height: 800 } });
    try {
      await preview.goto(MAP_URL);
      await preview.waitForFunction(() => initComplete);
      await preview.evaluate(() => loadJsonData({ schemaVersion: 9, name: 'Calendar', nodes: [
        { id: 9710, name: 'calendar', titleHtml: '=NEXTDAY($d,2)' },
        { id: 9711, parentId: 9710, titleHtml: '=LET($d,DATE(2026,12,30))' },
        { id: 9712, parentId: 9710, titleHtml: 'Schedule', rolledUp: false,
          bodyHtml: '<p>Previous day <span class="formula-value" data-formula="=PREVDAY($calendar.$d)">pending</span></p>' +
            '<table><tr><td data-formula="=NEXTMONTH($calendar.$d)">pending</td></tr></table>' }
      ] }));
      const assertDates = async () => {
        assert.equal(await preview.getByText('2027-01-01', { exact: true }).count(), 1);
        await preview.locator('.body-content td[data-formula]').getByText('2027-01-30', { exact: true }).waitFor();
        await preview.locator('.body-content p .formula-value').getByText('2026-12-29', { exact: true }).waitFor();
      };
      await assertDates();
      const download = await downloadMapArchive(preview);
      const bytes = await readFile(await download.path());
      await preview.evaluate(encoded => {
        MindMap.beginNativeJmm();
        MindMap.appendNativeJmmChunk(encoded);
        MindMap.stageNativeJmm('Calendar.jmm');
        if (!MindMap.openNativeJmm(null).opened) throw new Error('Calendar JMM did not reopen');
      }, bytes.toString('base64'));
      await assertDates();
    } finally {
      await preview.close();
    }
  });

  // === Task Status ===
  test('overdue badge shows', async () => {
    const r = await page.evaluate(() => {
      nodes[0].dueDate = '2020-01-01';
      nodes[0].checked = false;
      updateTaskStatus(nodes[0]);
      return nodes[0].el.querySelector('.task-badge')?.textContent || '';
    });
    if (!r.includes('d')) throw new Error('no badge: ' + r);
  });
  test('done badge shows check', async () => {
    const r = await page.evaluate(() => {
      nodes[0].dueDate = '2020-01-01';
      nodes[0].checked = true;
      updateTaskStatus(nodes[0]);
      return nodes[0].el.querySelector('.task-badge')?.textContent || '';
    });
    if (!r.includes('✓')) throw new Error('no check: ' + r);
  });
  test('today badge shows', async () => {
    const r = await page.evaluate(() => {
      const now = new Date();
      const today = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(now.getDate()).padStart(2,'0');
      nodes[0].dueDate = today;
      nodes[0].checked = false;
      updateTaskStatus(nodes[0]);
      return nodes[0]._taskStatus;
    });
    if (r !== 'today' && r !== 'pending') throw new Error('status: ' + r);
  });

  // === Wallpaper ===
  test('wallpaper image sets', async () => {
    const r = await page.evaluate(() => {
      nodes[0].cloud = { shape: 'rect', wallpaper: 'data:image/png;base64,abc' };
      nodes[0].type = 'board';
      drawClouds();
      return document.querySelector('svg image')?.getAttribute('href')?.slice(0, 10) || '';
    });
    if (!r.startsWith('data:')) throw new Error('no wallpaper');
  });
  test('selecting paper clears board wallpaper and keeps the cloud background', async () => {
    const result = await page.evaluate(() => {
      nodes[0].cloud.paper = 'lined';
      nodes[0].cloud.wallpaper = null;
      nodes[0].cloud.fill = '#ffccbc';
      drawClouds();
      return {
        hasWallpaper: !!document.querySelector('#clouds > image'),
        paperColor: document.querySelector('#clouds > pattern > rect')?.getAttribute('fill')
      };
    });
    assert.deepEqual(result, { hasWallpaper: false, paperColor: '#ffccbc' });
  });
  test('board has dashed border', async () => {
    const r = await page.evaluate(() => {
      const n = nodes[0];
      n.type = 'board';
      n.cloud = { shape: 'rect', board: true, border: '#90CAF9' };
      n.boardW = 200;
      n.boardH = 150;
      drawClouds();
      const paths = [...document.querySelectorAll('svg path')];
      return paths.map(p => p.getAttribute('stroke-dasharray')).filter(Boolean).join(',');
    });
    if (!r.includes('8')) throw new Error('no dash: ' + r);
  });

  // === Export ===
  test('export generates document', async () => {
    const html = await page.evaluate(() => {
      nodes[0].titleHtml = 'Root Title';
      nodes[0].bodyHtml = '<p>Root body</p>';
      return expandToDocument(nodes[0]);
    });
    if (!html.includes('Root Title')) throw new Error('missing title');
    if (!html.includes('<h1>')) throw new Error('missing h1');
    await page.getByRole('dialog', { name: 'HTML Document preview' }).getByRole('button', { name: 'Close', exact: true }).click();
  });
  test('export includes children', async () => {
    const html = await page.evaluate(() => {
      const c = createNode('Child', 400, 200, nodes[0]);
      c.titleHtml = 'Child Title';
      return expandToDocument(nodes[0]);
    });
    if (!html.includes('Child Title')) throw new Error('missing child');
    if (!html.includes('<h2>')) throw new Error('missing h2');
    await page.getByRole('dialog', { name: 'HTML Document preview' }).getByRole('button', { name: 'Close', exact: true }).click();
  });
  test('export skips folded', async () => {
    const html = await page.evaluate(() => {
      const c = nodes[0].children[0];
      if (c) { c.folded = true; c.children.push(createNode('Hidden', 500, 250, c)); }
      return expandToDocument(nodes[0]);
    });
    if (html.includes('Hidden')) throw new Error('folded not skipped');
    await page.getByRole('dialog', { name: 'HTML Document preview' }).getByRole('button', { name: 'Close', exact: true }).click();
  });

  // === LaTeX Export ===
  test('latex has documentclass', async () => {
    const tex = await page.evaluate(() => expandToLatex(nodes[0]));
    if (!tex.includes('\\documentclass')) throw new Error('missing documentclass');
  });
  test('latex escapes ampersand', async () => {
    const tex = await page.evaluate(() => {
      nodes[0].titleHtml = 'A & B';
      return expandToLatex(nodes[0]);
    });
    if (!tex.includes('\\&')) throw new Error('not escaped');
  });
  test('latex has sections', async () => {
    const tex = await page.evaluate(() => expandToLatex(nodes[0]));
    if (!tex.includes('\\section')) throw new Error('missing section');
  });

  // === Tree Export ===
  test('tree shows nesting', async () => {
    const text = await page.evaluate(() => {
      nodes[0].titleHtml = 'Root';
      return expandToTree(nodes[0]);
    });
    if (!text.includes('- Root')) throw new Error('missing root');
  });
  test('tree indents children', async () => {
    const text = await page.evaluate(() => expandToTree(nodes[0]));
    if (!text.includes('  -')) throw new Error('no indent');
  });
  test('tree includes body', async () => {
    const text = await page.evaluate(() => {
      nodes[0].bodyHtml = '<p>Body content here</p>';
      return expandToTree(nodes[0]);
    });
    if (!text.includes('Body content')) throw new Error('missing body');
  });

  // === Markdown Export ===
  test('markdown uses headings', async () => {
    const md = await page.evaluate(() => {
      nodes[0].titleHtml = 'Root';
      return expandToMarkdown(nodes[0]);
    });
    if (!md.includes('# Root')) throw new Error('missing h1');
  });
  test('markdown has h2 for children', async () => {
    const md = await page.evaluate(() => expandToMarkdown(nodes[0]));
    if (!md.includes('##')) throw new Error('missing h2');
  });
  test('markdown includes body', async () => {
    const md = await page.evaluate(() => {
      nodes[0].bodyHtml = '<p>Markdown body</p>';
      return expandToMarkdown(nodes[0]);
    });
    if (!md.includes('Markdown body')) throw new Error('missing body');
  });

  // === No Errors ===
  test('promote creates subnode', async () => {
    const r = await page.evaluate(() => {
      const before = nodes.length;
      const n = nodes[0];
      n.bodyHtml = '<p>Selected text here</p>';
      openTiptapEditor(n, 'body');
      tiptapEditor.commands.setTextSelection({ from: 1, to: 10 });
      promoteToSubnode(n);
      return nodes.length > before;
    });
    if (!r) throw new Error('no subnode created');
  });
  test('promoted link is dashed', async () => {
    const r = await page.evaluate(() => {
      scheduleLayout();
      const paths = [...document.querySelectorAll('svg path')];
      return paths.some(p => p.getAttribute('stroke-dasharray') === '4 3');
    });
    if (!r) throw new Error('no dashed link');
  });
  test('promoted link is pink', async () => {
    const r = await page.evaluate(() => {
      const paths = [...document.querySelectorAll('svg path')];
      return paths.some(p => p.getAttribute('stroke') === '#E91E63');
    });
    if (!r) throw new Error('no pink link');
  });

  test('wiki link creates edge', async () => {
    const r = await page.evaluate(() => {
      const target = nodes[0];
      target.name = 'target';
      const src = createNode('source', 400, 300, target);
      src.bodyHtml = '<p>See [[target]] for details</p>';
      src.el.querySelector('.body-content').innerHTML = src.bodyHtml;
      updateWikiLinks();
      return src.softLinks && src.softLinks.length > 0;
    });
    if (!r) throw new Error('no link created');
  });
  test('wiki link renders as anchor', async () => {
    const r = await page.evaluate(() => {
      const src = nodes.find(n => n.bodyHtml && n.bodyHtml.includes('[['));
      return src ? src.el.querySelector('.wiki-link') !== null : false;
    });
    if (!r) throw new Error('no anchor');
  });
  test('wiki link with display text', async () => {
    const r = await page.evaluate(() => {
      const target = nodes.find(n => n.name === 'target');
      const src = createNode('src2', 450, 350, target);
      src.bodyHtml = '<p>Click [[target|here]]</p>';
      src.el.querySelector('.body-content').innerHTML = src.bodyHtml;
      updateWikiLinks();
      const link = src.el.querySelector('.wiki-link');
      return link ? link.textContent : '';
    });
    if (r !== 'here') throw new Error('display text wrong: ' + r);
  });

  test('query node finds matches', async () => {
    const r = await page.evaluate(() => {
      const target = createNode('Budget Report', 400, 400, nodes[0]);
      const q = createNode('Query', 500, 400, nodes[0]);
      q.query = 'budget';
      updateQueryNodes();
      return q._queryCount;
    });
    if (r < 1) throw new Error('no matches');
  });
  test('query renders results', async () => {
    const r = await page.evaluate(() => {
      const q = nodes.find(n => n.query === 'budget' && n.text === 'Query');
      return q ? q.el.querySelectorAll('.query-result').length : 0;
    });
    if (r < 1) throw new Error('no results rendered');
  });
  test('query tag filter works', async () => {
    const r = await page.evaluate(() => {
      const tagged = createNode('Tagged', 400, 450, nodes[0]);
      tagged.tags = ['urgent'];
      const q = createNode('TagQuery', 500, 450, nodes[0]);
      q.query = 'tag:urgent';
      updateQueryNodes();
      return q._queryCount;
    });
    if (r < 1) throw new Error('tag filter failed');
  });

  test('query body scrolls to every match across maps with a wheel or swipe', async () => {
    for (const mobile of [false, true]) {
      const mapPage = await browser.newPage({ viewport: { width: 650, height: 740 }, isMobile: mobile, hasTouch: mobile });
      try {
        await mapPage.goto(MAP_URL);
        await mapPage.waitForFunction(() => initComplete);
        await mapPage.evaluate(() => {
          loadJsonData({ schemaVersion: 9, nodes: [
            { id: 6010, titleHtml: 'Work', x: 120, y: 120 },
            { id: 6011, parentId: 6010, titleHtml: 'Open tasks', query: 'context:todo', bodyW: 245, bodyH: 160 },
            { id: 6012, parentId: 6010, titleHtml: 'First task', context: 'todo' },
            { id: 6030, titleHtml: 'Personal', x: 500, y: 500 },
            { id: 6031, parentId: 6030, titleHtml: 'Folded branch', folded: true },
            ...Array.from({ length: 13 }, (_, i) => ({
              id: 6032 + i, parentId: 6031, titleHtml: `Personal task ${i + 1}`, context: 'todo'
            }))
          ] });
          setMapMinimized(nodes.find(n => n.id === 6030), true);
          selectAndPan(nodes.find(n => n.id === 6011));
        });
        const query = mapPage.locator('.node.selected');
        await query.locator(':scope > .titlebar > .rollup').click();
        const list = query.locator(':scope > .body.open > .body-content');
        await list.waitFor();
        await list.evaluate(el => waitForTransitions(el.parentElement, ['max-height', 'height']));
        assert.equal(await list.getByRole('button').count(), 14);
        const last = list.getByRole('button', { name: 'Personal task 13', exact: true });
        const touch = mobile ? await mapPage.context().newCDPSession(mapPage) : null;
        for (let i = 0; i < 8 && !await last.evaluate(el => {
          const host = el.parentElement;
          return el.getBoundingClientRect().bottom <= host.getBoundingClientRect().bottom + 1;
        }); i++) {
          const rect = await list.boundingBox();
          const x = Math.round(rect.x + rect.width / 2);
          const y = Math.round(rect.y + rect.height * 0.84);
          if (touch) {
            await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            for (const fraction of [0.12, 0.25, 0.4, 0.55, 0.7]) {
              const delta = Math.round(rect.height * fraction);
              await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - delta }] });
            }
            await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else {
            await mapPage.mouse.move(x, y);
            await mapPage.mouse.wheel(0, 550);
          }
          await list.evaluate(el => new Promise(resolve => setTimeout(resolve, 120)));
        }
        const lastBox = await last.boundingBox();
        const listBox = await list.boundingBox();
        const lastY = lastBox.y + lastBox.height / 2;
        assert.ok(lastY > listBox.y && lastY < listBox.y + listBox.height, 'the last result scrolls into view');
        if (mobile) await mapPage.touchscreen.tap(lastBox.x + lastBox.width / 2, lastY);
        else await mapPage.mouse.click(lastBox.x + lastBox.width / 2, lastY);
        await mapPage.waitForFunction(() => selected?.id === 6044 && selected.el.isConnected);
        assert.equal(await mapPage.evaluate(() => nodes.find(n => n.id === 6030).minimized), false);
      } finally {
        await mapPage.close();
      }
    }
  });

  test('gtd today view works', async () => {
    const r = await page.evaluate(() => {
      const task = createNode('Today Task', 400, 500, nodes[0]);
      task.checkEnabled = true;
      task.dueDate = new Date().toISOString().slice(0, 10);
      updateTaskStatus(task);
      const view = createNode('Today', 500, 500, nodes[0]);
      view.gtdView = 'today';
      updateGTDViews();
      return view._gtdCount;
    });
    if (r < 1) throw new Error('no today items');
  });
  test('gtd overdue view works', async () => {
    const r = await page.evaluate(() => {
      const task = createNode('Old Task', 400, 550, nodes[0]);
      task.checkEnabled = true;
      task.dueDate = '2020-01-01';
      updateTaskStatus(task);
      const view = createNode('Overdue', 500, 550, nodes[0]);
      view.gtdView = 'overdue';
      updateGTDViews();
      return view._gtdCount;
    });
    if (r < 1) throw new Error('no overdue items');
  });
  test('gtd context filter works', async () => {
    const r = await page.evaluate(() => {
      const task = createNode('Work Task', 400, 600, nodes[0]);
      task.checkEnabled = true;
      task.context = 'work';
      const view = createNode('Work', 500, 600, nodes[0]);
      view.gtdView = 'context:work';
      updateGTDViews();
      return view._gtdCount;
    });
    if (r < 1) throw new Error('context filter failed');
  });

  test('project detects active', async () => {
    const r = await page.evaluate(() => {
      const p = createNode('Project', 400, 650, nodes[0]);
      const t1 = createNode('Task 1', 500, 650, p);
      t1.checkEnabled = true;
      const t2 = createNode('Task 2', 500, 700, p);
      t2.checkEnabled = true;
      updateProjectStatus();
      return p._projectStatus;
    });
    if (r !== 'active') throw new Error('expected active, got ' + r);
  });
  test('project detects complete', async () => {
    const r = await page.evaluate(() => {
      const p = nodes.find(n => n._projectStatus === 'active');
      if (!p) return 'skip';
      p.children.forEach(c => c.checked = true);
      updateProjectStatus();
      return p._projectStatus;
    });
    if (r !== 'skip' && r !== 'complete') throw new Error('expected complete, got ' + r);
  });
  test('project detects waiting', async () => {
    const r = await page.evaluate(() => {
      const p = createNode('Waiting Project', 400, 750, nodes[0]);
      const t1 = createNode('Wait 1', 500, 750, p);
      t1.checkEnabled = true;
      t1.context = 'waiting';
      const t2 = createNode('Wait 2', 500, 800, p);
      t2.checkEnabled = true;
      t2.context = 'waiting';
      updateProjectStatus();
      return p._projectStatus;
    });
    if (r !== 'waiting') throw new Error('expected waiting, got ' + r);
  });

  test('no JS errors', async () => {
    if (errors.length) throw new Error(errors.join('; '));
  });

  let passed = 0, failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('PASS', t.name);
      passed++;
    } catch (e) {
      console.log('FAIL', t.name, '-', e.message);
      failed++;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  await browser.close();
  process.exit(failed ? 1 : 0);
}

run().catch(e => { console.error(e); process.exit(1); });
