#!/usr/bin/env node
'use strict';

/**
 * 今日头条 · 本地图片上传 + 发布（Playwright 进阶工具）
 * ---------------------------------------------------------------
 * 用途：当"内置浏览器点按"路线传不了本地图片（卡在系统文件对话框）时，
 *       用 Playwright 的 setInputFiles 直接把本地文件写入 input[type=file]，
 *       完全绕过文件对话框。可一并完成：填标题、填正文、插正文首图、设封面、预览并发布。
 *
 * 前置：
 *   npm i playwright
 *   npx playwright install chromium
 *
 * 用法：
 *   # 首次登录（弹出浏览器，用头条 App 扫码；登录态存进 --user-data 目录）
 *   node scripts/upload_local_image.js login --user-data ./.tt-profile
 *
 *   # 填写并发布（正文可来自文件）
 *   node scripts/upload_local_image.js publish --user-data ./.tt-profile \
 *     --title "标题（≤30字）" --content-file ./正文.txt \
 *     --images "C:/path/a.jpg" "C:/path/b.jpg"
 *
 *   # 只填不发，人工检查
 *   node scripts/upload_local_image.js publish ... --no-publish --keep-open
 *
 * 说明：实现逻辑移植自 2026-09 实战验证过的 toutiao-publisher（成功发布 4 篇），
 *       但未在每台机器实测。若头条改版导致选择器失效，改下面 SELECTORS / 特征匹配处即可。
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// ===================== 选择器（头条改版时优先改这里） =====================
const SELECTORS = {
  titleInput: 'textarea[placeholder*="标题"], textarea.graphic-input, textarea.d-textarea',
  editorPrimary: 'div[contenteditable="true"].ProseMirror',
  editorFallback: 'div[contenteditable="true"]',
  imageFileInput: 'input[type="file"][accept*="image"]',
  publishBtnText: '预览并发布',
  confirmBtnText: '确认发布',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ===================== 参数解析 =====================
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    if (key === 'images') {
      const vals = [];
      let j = i + 1;
      while (j < argv.length && !argv[j].startsWith('--')) { vals.push(argv[j]); j++; }
      out.images = vals;
      i = j - 1;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

// ===================== 浏览器上下文（持久化登录态） =====================
async function launchContext(opts) {
  const dir = path.resolve(opts['user-data'] || './.tt-profile');
  fs.mkdirSync(dir, { recursive: true });
  return chromium.launchPersistentContext(dir, {
    headless: !!opts.headless,
    slowMo: 300,
    viewport: { width: 1280, height: 900 },
    args: ['--disable-blink-features=AutomationControlled'],
  });
}

// ===================== 关掉"头条创作助手"抽屉（遮罩会拦截点击） =====================
async function hideDrawer(page) {
  await page.evaluate(() => {
    document
      .querySelectorAll('.byte-drawer-wrapper, .byte-drawer-mask, .ai-assistant-drawer')
      .forEach((el) => { el.style.display = 'none'; el.style.pointerEvents = 'none'; });
  }).catch(() => {});
  const closeBtn = page.locator('.ai-assistant-drawer button, .byte-drawer-wrapper button').first();
  if (await closeBtn.count()) await closeBtn.click({ timeout: 2000 }).catch(() => {});
  await sleep(300);
}

// ===================== 标题（React 表单专用注入 + 键盘兜底） =====================
async function fillTitle(page, title) {
  if (!title) return;
  const len = [...title].length;
  if (len > 30) throw new Error(`标题超长（${len} > 30 字）：${title}`);

  const el = page.locator(SELECTORS.titleInput).first();
  await el.waitFor({ state: 'visible', timeout: 15000 });
  await el.click();

  // React 不感知 fill()，用原生 setter + input/change 事件
  await page.evaluate(({ sel, text }) => {
    const t = document.querySelector(sel.split(',')[0].trim());
    if (!t) return;
    t.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(t, text);
    t.dispatchEvent(new Event('input', { bubbles: true }));
    t.dispatchEvent(new Event('change', { bubbles: true }));
    t.blur();
  }, { sel: SELECTORS.titleInput, text: title });
  await sleep(800);

  let hint = await page.evaluate(() => {
    const m = (document.body.innerText || '').match(/还需输入\s*\d+\s*个字/);
    return m ? m[0] : null;
  }).catch(() => null);

  if (hint) {
    console.warn(`[title] 标题未被接受（${hint}），改用键盘输入…`);
    await el.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(title, { delay: 20 });
    await sleep(800);
    hint = await page.evaluate(() => {
      const m = (document.body.innerText || '').match(/还需输入\s*\d+\s*个字/);
      return m ? m[0] : null;
    }).catch(() => null);
    if (hint) throw new Error('标题仍未被接受：' + hint);
  }
  console.log(`[title] 已填（${len} 字）：${title}`);
}

// ===================== 正文（ProseMirror 用 execCommand 注入） =====================
async function fillContent(page, content) {
  if (!content) return;
  const editor = page.locator(SELECTORS.editorPrimary + ', ' + SELECTORS.editorFallback).first();
  await editor.waitFor({ state: 'visible', timeout: 15000 });
  await editor.click();

  const res = await page.evaluate(({ text }) => {
    const el = document.querySelector('div[contenteditable="true"].ProseMirror')
      || document.querySelector('div[contenteditable="true"]');
    if (!el) return { ok: false, reason: '未找到 contenteditable 编辑器' };
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('delete', false);
    const lines = text.split(/\n+/).map((l) => l.trimEnd()).filter((l) => l.length > 0);
    lines.forEach((line, i) => {
      if (i > 0) document.execCommand('insertParagraph', false);
      document.execCommand('insertText', false, line);
    });
    return { ok: true, len: el.innerText.length };
  }, { text: content });

  if (!res.ok) throw new Error('正文注入失败：' + (res.reason || ''));
  await sleep(800);

  const count = await page.evaluate(() => {
    const m = (document.body.innerText || '').match(/共\s*(\d+)\s*字/);
    return m ? parseInt(m[1], 10) : -1;
  }).catch(() => -1);
  console.log(`[content] 已注入，页面字数：共 ${count} 字`);
  if (count === 0) throw new Error('正文未被编辑器接受（页面字数为 0）');
}

// ===================== 光标定位（图片插入位置以点按钮时的光标为锚点） =====================
async function setEditorCursor(page, atTop) {
  await page.evaluate((top) => {
    const el = document.querySelector('div[contenteditable="true"].ProseMirror')
      || document.querySelector('div[contenteditable="true"]');
    if (!el) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(top);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }, !!atTop).catch(() => {});
}

async function countEditorImgs(page) {
  return page.evaluate(() => {
    const el = document.querySelector('div[contenteditable="true"].ProseMirror')
      || document.querySelector('div[contenteditable="true"]');
    return el ? el.querySelectorAll('img').length : 0;
  }).catch(() => 0);
}

// ===================== 找正文工具栏的图片按钮（纯图标，靠 SVG 特征） =====================
async function findImageToolbarBtn(page) {
  const idx = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('.syl-toolbar-button'));
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      const html = b.innerHTML || '';
      const aria = (b.getAttribute('aria-label') || '') + (b.getAttribute('title') || '');
      if (/图片|图像|picture/i.test(aria)) return i;
      // 图片按钮 SVG：外框 rect(width=16 height=14) + 圆形（太阳）
      if (/width="16" height="14"/.test(html) && /<circle/.test(html)) return i;
    }
    return -1;
  });
  return idx >= 0 ? page.locator('.syl-toolbar-button').nth(idx) : null;
}

// ===================== 上传图片到正文（core） =====================
async function uploadImages(page, images) {
  if (!images || !images.length) return;
  const abs = images.map((p) => path.resolve(p));
  const missing = abs.filter((p) => !fs.existsSync(p));
  if (missing.length) throw new Error('图片不存在：\n  ' + missing.join('\n  '));

  // 把光标放到正文开头 → 图片才会插在文章最前
  await setEditorCursor(page, true);

  const btn = await findImageToolbarBtn(page);
  if (!btn) throw new Error('未找到正文图片按钮（.syl-toolbar-button 的 SVG 特征不匹配，请重新采集）');

  let input = page.locator(SELECTORS.imageFileInput).first();
  if ((await input.count()) === 0) {
    await btn.click();
    await sleep(1500);
    input = page.locator(SELECTORS.imageFileInput).first();
  }
  if ((await input.count()) === 0) throw new Error('点击图片按钮后未出现图片 file input（弹窗未打开）');
  await input.waitFor({ state: 'attached', timeout: 10000 });
  console.log('[img] 图片上传弹窗已打开');

  for (let i = 0; i < abs.length; i++) {
    const expected = i + 1;
    console.log(`[img] 上传 ${expected}/${abs.length}：${path.basename(abs[i])}`);
    await input.setInputFiles(abs[i]);
    const t0 = Date.now();
    let ok = false;
    while (Date.now() - t0 < 60000) {
      await sleep(1500);
      const n = await page.evaluate(() => {
        const m = (document.body.innerText || '').match(/已上传\s*(\d+)\s*张图片/);
        return m ? parseInt(m[1], 10) : 0;
      }).catch(() => 0);
      if (n >= expected) { ok = true; break; }
      const err = await page.evaluate(() => {
        const m = (document.body.innerText || '').match(/上传失败[^\n]{0,40}|图片格式[^\n]{0,30}|大小超出[^\n]{0,30}/);
        return m ? m[0] : null;
      }).catch(() => null);
      if (err) throw new Error('图片上传出错：' + err);
    }
    if (!ok) throw new Error(`第 ${expected} 张上传超时（未见"已上传 ${expected} 张图片"）`);
  }

  // 必须点弹窗"确定"，否则图片不会插入正文
  const clicked = await page.evaluate(() => {
    const divs = Array.from(document.querySelectorAll('div'));
    const holder = divs
      .filter((d) => /已上传\s*\d+\s*张图片/.test(d.innerText || '') && d.querySelectorAll('button').length > 0)
      .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
    const scope = holder || document;
    const b = Array.from(scope.querySelectorAll('button'))
      .find((x) => (x.innerText || '').trim() === '确定' && x.offsetParent !== null);
    if (b) { b.click(); return true; }
    return false;
  });
  if (!clicked) throw new Error('未找到上传弹窗的"确定"按钮，图片不会插入正文');

  // 等正文 <img> 数达标
  const t1 = Date.now();
  let done = false;
  while (Date.now() - t1 < 30000) {
    await sleep(1000);
    if ((await countEditorImgs(page)) >= abs.length) { done = true; break; }
  }
  if (!done) throw new Error(`点"确定"后正文未插入图片（${await countEditorImgs(page)}/${abs.length}）`);

  // 清理正文开头残留的空段落
  const cleaned = await page.evaluate(() => {
    const el = document.querySelector('div[contenteditable="true"].ProseMirror')
      || document.querySelector('div[contenteditable="true"]');
    if (!el || !el.firstElementChild) return false;
    const first = el.firstElementChild;
    if ((first.innerText || '').trim() || first.querySelector('img')) return false;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }).catch(() => false);
  if (cleaned) { await page.keyboard.press('Delete').catch(() => {}); await sleep(600); }

  console.log(`[img] ✓ ${abs.length} 张已插入正文开头`);
}

// ===================== 封面 =====================
async function hasCoverThumb(page) {
  return page.evaluate(() => {
    const wrap = document.querySelector('.article-cover-images');
    if (!wrap) return false;
    if (wrap.querySelectorAll('img').length) return true;
    return Array.from(wrap.querySelectorAll('div'))
      .some((d) => ((d.style && d.style.backgroundImage) || '').includes('url'));
  }).catch(() => false);
}

async function ensureCover(page, firstImage) {
  for (let k = 0; k < 15; k++) {
    await sleep(1000);
    if (await hasCoverThumb(page)) break;
  }

  if (!(await hasCoverThumb(page)) && firstImage) {
    console.warn('[cover] 封面未自动出图，尝试上传首图作为封面…');
    try {
      const before = await page.evaluate(() => document.querySelectorAll('input[type="file"]').length);
      const add = page.locator('.article-cover-add').first();
      if (await add.count()) {
        await add.click();
        await sleep(1500);
        const after = await page.evaluate(() => document.querySelectorAll('input[type="file"]').length);
        const input = after > before
          ? page.locator('input[type="file"]').nth(before)
          : page.locator(SELECTORS.imageFileInput).first();
        if (await input.count()) {
          await input.setInputFiles(path.resolve(firstImage));
          for (let k = 0; k < 15; k++) {
            await sleep(1000);
            if (await hasCoverThumb(page)) break;
          }
        }
      }
    } catch (e) {
      console.warn('[cover] 封面上传异常：' + e.message.slice(0, 80));
    }
  }

  // 选"单图"（默认即是，点一次保险）
  const radio = page.locator('.article-cover-radio-group label:has(span:text-is("单图"))').first();
  if (await radio.count()) await radio.click({ timeout: 4000 }).catch(() => {});

  console.log('[cover] 封面处理完成：' + ((await hasCoverThumb(page)) ? '已显示图片' : '⚠️ 未检测到图片'));
}

// ===================== 按文字点选项（广告/声明/无封面） =====================
async function pickOptionByText(page, text) {
  const cands = [`label:has-text("${text}")`, `span:text-is("${text}")`, `:text-is("${text}")`];
  for (const sel of cands) {
    const loc = page.locator(sel).first();
    if ((await loc.count()) > 0) {
      try {
        await loc.scrollIntoViewIfNeeded({ timeout: 2000 });
        await loc.click({ timeout: 4000 });
        return true;
      } catch (e) { /* 试下一种 */ }
    }
  }
  return page.evaluate((t) => {
    const els = Array.from(document.querySelectorAll('span, div, label, a, button, p'));
    let target = els.find((el) => el.children.length === 0 && (el.textContent || '').trim() === t);
    if (!target) {
      const c = els.filter((el) => (el.textContent || '').trim().includes(t));
      target = c.length ? c[c.length - 1] : null;
    }
    if (!target) return false;
    (target.closest('label') || target.closest('[class*="radio"]') || target.parentElement || target).click();
    return true;
  }, text).catch(() => false);
}

// ===================== 预览并发布 → 确认发布 =====================
async function doPublish(page) {
  const beforeUrl = page.url();
  await hideDrawer(page);

  const btn = page.locator(`button:has-text("${SELECTORS.publishBtnText}")`).last();
  if ((await btn.count()) === 0) throw new Error('未找到"预览并发布"按钮');
  await btn.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  await sleep(500);
  await btn.click({ timeout: 15000 });
  console.log('[publish] 已点"预览并发布"，等待"确认发布"…');

  let confirmed = false;
  for (let k = 0; k < 20; k++) {
    await sleep(1000);
    const c = page.locator(`button:has-text("${SELECTORS.confirmBtnText}")`).last();
    if ((await c.count()) > 0) {
      try {
        await c.scrollIntoViewIfNeeded({ timeout: 3000 });
        await c.click({ timeout: 5000 });
        confirmed = true;
        console.log(`[publish] 第 ${k + 1} 秒已点"确认发布"`);
        break;
      } catch (e) { /* 继续等 */ }
    }
  }
  if (!confirmed) throw new Error('20 秒内未出现或点不到"确认发布"');

  for (let j = 0; j < 20; j++) {
    await sleep(1000);
    if (page.url() !== beforeUrl) {
      console.log('[publish] ✓ 页面跳转，发布成功：' + page.url());
      return true;
    }
    const ok = await page.evaluate(() => /发布成功/.test(document.body.innerText || '')).catch(() => false);
    if (ok) { console.log('[publish] ✓ 检测到"发布成功"'); return true; }
  }
  throw new Error('未检测到成功跳转或成功提示，请人工核对（可能被前端校验拦截）');
}

// ===================== 子命令：login =====================
async function cmdLogin(opts) {
  const ctx = await launchContext(opts);
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto('https://mp.toutiao.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  console.log('[login] 请在打开的浏览器里扫码登录（最长等待 180 秒）…');

  const t0 = Date.now();
  let ok = false;
  while (Date.now() - t0 < 180000) {
    await sleep(2000);
    const loggedIn = await page.evaluate(() => /创作的第|退出登录|内容管理/.test(document.body.innerText || ''))
      .catch(() => false);
    if (loggedIn && !/\/auth\/login|\/login/.test(page.url())) { ok = true; break; }
  }

  if (ok) console.log('[login] ✓ 登录成功，登录态已保存到 ' + path.resolve(opts['user-data'] || './.tt-profile'));
  else console.error('[login] ✗ 未检测到登录成功（超时或被关窗），请重试');
  if (!opts['keep-open']) await ctx.close().catch(() => {});
}

// ===================== 子命令：publish =====================
async function cmdPublish(opts) {
  const content = opts['content-file']
    ? fs.readFileSync(path.resolve(opts['content-file']), 'utf8')
    : opts.content;
  const images = Array.isArray(opts.images) ? opts.images : (opts.images ? [opts.images] : []);

  const ctx = await launchContext(opts);
  const page = ctx.pages()[0] || (await ctx.newPage());
  try {
    await page.goto('https://mp.toutiao.com/profile_v4/graphic/publish', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    await sleep(3500);
    if (/\/auth\/login|\/login/.test(page.url())) throw new Error('未登录或登录态过期，请先运行 login');

    // 若有自动保存的草稿，点"继续"载入
    const cont = page.locator('button:has-text("继续"), a:has-text("继续")').first();
    if ((await cont.count()) > 0) {
      await cont.click().catch(() => {});
      await sleep(1500);
      console.log('[draft] 已点"继续"载入草稿');
    }

    await hideDrawer(page);
    await fillTitle(page, opts.title);
    await fillContent(page, content);

    if (images.length) {
      await uploadImages(page, images);
      await ensureCover(page, images[0]);
    } else {
      console.log('[img] 无图片，选择"无封面"');
      await pickOptionByText(page, '无封面');
      await sleep(600);
    }

    await hideDrawer(page);
    await pickOptionByText(page, '不投放广告');
    await sleep(400);
    await pickOptionByText(page, '引用AI');
    await sleep(400);

    if (opts['no-publish']) {
      console.log('[done] 已填写完成（--no-publish，未发布）。请人工检查后手动点发布。');
    } else {
      await doPublish(page);
      console.log('[done] ✓ 发布流程已完成');
    }
  } finally {
    if (!opts['keep-open']) await ctx.close().catch(() => {});
  }
}

// ===================== 入口 =====================
(async () => {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const opts = parseArgs(argv.slice(1));
  try {
    if (cmd === 'login') {
      await cmdLogin(opts);
    } else if (cmd === 'publish') {
      await cmdPublish(opts);
    } else {
      console.log(
        '用法：\n' +
        '  node upload_local_image.js login --user-data ./.tt-profile\n' +
        '  node scripts/upload_local_image.js publish --user-data ./.tt-profile \\\n' +
        '       --title "标题（≤30字）" --content-file ./正文.txt --images a.jpg b.jpg \\\n' +
        '       [--no-publish] [--keep-open] [--headless]'
      );
      process.exit(1);
    }
  } catch (e) {
    console.error('[error] ' + e.message);
    process.exit(1);
  }
})();
