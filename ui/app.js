(async () => {
  await Kit.init();

  const h = Kit.h;
  const inputEl = Kit.$('#input');
  const resultsEl = Kit.$('#results');
  const accountEl = Kit.$('#account');
  const qualityEl = Kit.$('#quality');
  const qualityHintEl = Kit.$('#qualityHint');
  const jobCountEl = Kit.$('#jobCount');
  const namePreviewEl = Kit.$('#namePreview');

  let sources = [];
  let account = { loggedIn: false };
  let jobs = null;

  // ---------------- 标签页 ----------------
  const views = {};
  for (const el of Kit.$$('[data-view]')) views[el.dataset.view] = el;
  const tabs = Kit.$$('#tabs .kit-tab');
  function showTab(name) {
    for (const t of tabs) t.classList.toggle('active', t.dataset.tab === name);
    for (const key of Object.keys(views)) views[key].classList.toggle('active', key === name);
    if (name === 'jobs' && jobs) jobs.refresh().catch(() => {});
  }
  for (const t of tabs) t.addEventListener('click', () => showTab(t.dataset.tab));

  // ---------------- 账号 ----------------
  function accountName(st) {
    if (!st.loggedIn) return '';
    return st.name || `咪咕账号 ${st.userId}`;
  }

  async function renderAccount() {
    try {
      account = await Kit.invoke('login.check');
    } catch (e) {
      account = { loggedIn: false };
    }
    Kit.clear(accountEl);
    if (account.loggedIn) {
      accountEl.append(
        h('span', { class: 'kit-badge ok' }, '已登录'),
        h('span', { class: 'kit-muted migu-acc-name', title: account.userId || '', style: { fontSize: '12px' } }, accountName(account)),
        account.vip ? h('span', { class: 'kit-badge brand' }, '会员') : null,
        account.tokenInvalid ? h('span', { class: 'kit-badge warn' }, '登录已失效') : null,
        account.tokenInvalid ? h('button', { class: 'kit-btn sm primary', onClick: (e) => openLogin(e.currentTarget) }, '重新登录') : null,
        h('button', { class: 'kit-btn sm ghost', onClick: () => logout() }, '退出')
      );
    } else {
      const buttons = [];
      if (account.tokenMissing || account.hasCookie) {
        buttons.push(h('button', { class: 'kit-btn sm ghost', onClick: (e) => readCookieLogin(e.currentTarget) }, '读取登录'));
      }
      buttons.push(h('button', { class: 'kit-btn sm primary', onClick: (e) => openLogin(e.currentTarget) }, '登录'));
      accountEl.append(
        h('span', { class: 'kit-badge warn' }, account.tokenMissing ? '网页已登录·缺凭证' : '未登录'),
        ...buttons
      );
    }
    renderQualityHint();
    const stEl = Kit.$('#settingsAccountStatus');
    if (stEl) {
      stEl.textContent = account.loggedIn
        ? `当前已登录：${accountName(account)}${account.vip ? '（会员）' : '（普通账号）'}${account.tokenInvalid ? ' · 凭证已失效，请重新登录' : ''}`
        : '当前未登录：请点右侧按钮或右上角「登录」（两处为同一个统一登录入口）';
    }
  }

  function renderQualityHint() {
    if (!qualityHintEl) return;
    if (!account.loggedIn) {
      qualityHintEl.textContent = '没有登录：只能下标清 / 高清；选会员档位时服务器会自动降级（右上角点「登录」可用会员账号）。';
      return;
    }
    if (account.tokenInvalid) {
      qualityHintEl.textContent = '登录凭证已失效（服务器不认这个账号）：点右上角「重新登录」后再下载，否则咪咕只会给 480P。';
      return;
    }
    if (account.vip) {
      qualityHintEl.textContent = `已登录会员${account.vipEnd ? `（${account.vipEnd} 到期）` : ''}：蓝光 / 原画 / 4K 按片源和账号权限可下。`;
    } else {
      qualityHintEl.textContent = '已登录（账号不是会员）：会员档位会自动降到能下的清晰度。';
    }
  }

  async function openLogin(btn) {
    try {
      if (btn) btn.disabled = true;
      const r = await Kit.invoke('login.open');
      if (r && r.opened) {
        Kit.toast('登录窗口已打开：在网页里扫码或填手机号登录，登录好后点窗口左上角「保存登录」（Ctrl+S），会自动关窗', 'ok', 6000);
      }
    } catch (err) {
      Kit.handleError(err);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /** 网页里已经登录（有 Cookie）但没读到 token：当场用 Cookie 换一次 token */
  async function readCookieLogin(btn) {
    await Kit.busy(btn, async () => {
      try {
        const r = await Kit.invoke('login.sync');
        if (r && r.ok) {
          Kit.toast(`已读取登录：${r.name || ('咪咕账号 ' + (r.userId || ''))}`, 'ok', 3000);
        } else {
          Kit.toast(`${(r && r.reason) || '没读到登录'}。可以先点「登录」在插件里登录一次，或点「官网浏览」在网页里登录后点窗口里的「同步登录」`, 'warn', 7000);
        }
        await renderAccount();
      } catch (err) {
        Kit.handleError(err);
      }
    });
  }

  async function logout() {
    const ok = await Kit.confirm({ message: '退出插件里的咪咕登录？已下载的文件不受影响。', okText: '退出' });
    if (!ok) return;
    try {
      await Kit.invoke('login.logout');
      await renderAccount();
      Kit.toast('已退出登录', 'ok', 1500);
    } catch (err) {
      Kit.handleError(err);
    }
  }

  Kit.on('account', () => renderAccount().catch(() => {}));
  Kit.on('accounts', () => renderAccount().catch(() => {}));
  Kit.on('account.closed', () => renderAccount().catch(() => {}));
  Kit.on('license', () => renderAccount().catch(() => {}));

  // ---------------- 解析 ----------------
  function coverOf(source) {
    if (!source.cover) return h('div', { class: 'migu-cover' }, '暂无封面');
    return h('div', { class: 'migu-cover' },
      h('img', { src: source.cover, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' }));
  }

  function episodeRow(source, item) {
    const cb = h('input', { type: 'checkbox', checked: item.selected !== false });
    cb.addEventListener('change', () => {
      item.selected = cb.checked;
      updateSourceSummary(source);
    });
    const tags = [];
    if (item.vip) tags.push(h('span', { class: 'migu-tag vip', title: item.tipText || '会员内容' }, 'VIP'));
    if (item.downloaded) tags.push(h('span', { class: 'migu-tag done', title: item.downloaded, onClick: (e) => { e.preventDefault(); Kit.invoke('kit:reveal', { path: item.downloaded }).catch(Kit.handleError); } }, '已下载'));
    return h('label', { class: 'migu-episode', title: `${item.name}${item.downloaded ? `\n已下载：${item.downloaded}` : ''}` },
      cb,
      h('span', { class: 'migu-episode-name' }, item.name || `第 ${item.index} 集`),
      item.durationText ? h('span', { class: 'migu-episode-dur' }, item.durationText.replace(/^00:/, '')) : null,
      tags.length ? tags : null);
  }

  function selectedCount(source) {
    return source.items.filter((x) => x.selected !== false).length;
  }

  function unitOf(source) {
    if (source.kind === 'replay') return '个回放';
    if (source.kind === 'clip') return '个片段';
    return '集';
  }

  function updateSourceSummary(source, card) {
    const el = (card || source._card) && (card || source._card).querySelector('.migu-source-count');
    const n = selectedCount(source);
    if (el) el.textContent = `已选 ${n} / ${source.items.length} ${unitOf(source)}`;
    const btn = (card || source._card) && (card || source._card).querySelector('.migu-download-btn');
    if (btn) {
      btn.disabled = n === 0;
      btn.textContent = n ? `下载选中（${n}）` : '请先勾选';
    }
    const all = (card || source._card) && (card || source._card).querySelector('.migu-select-all');
    if (all) all.checked = n === source.items.length && n > 0;
  }

  function sourceCard(source) {
    const card = h('div', { class: 'kit-card migu-source' });
    source._card = card;

    const allCb = h('input', { type: 'checkbox', checked: true });
    allCb.className = 'migu-select-all';
    allCb.style.cssText = 'accent-color:var(--brand-primary);width:15px;height:15px;margin:0';
    allCb.addEventListener('change', () => {
      for (const item of source.items) item.selected = allCb.checked;
      for (const el of card.querySelectorAll('.migu-episode input')) el.checked = allCb.checked;
      updateSourceSummary(source, card);
    });

    const downloadBtn = h('button', { class: 'kit-btn primary migu-download-btn' }, '下载选中');
    downloadBtn.addEventListener('click', async () => {
      const picked = source.items.filter((x) => x.selected !== false);
      const items = picked.map((x) => ({ pid: x.pid, name: x.name, index: x.index, vip: !!x.vip }));
      if (!items.length) return;
      // 有 VIP 集又没有登录会员账号：先说明，确认后只下试看片段（不越过权限）
      let allowTrial = false;
      const vipCount = picked.filter((x) => x.vip).length;
      if (vipCount && !account.loggedIn) {
        const go = await Kit.confirm({
          message: `选中的 ${vipCount} ${unitOf(source)}带 VIP 标记。没有登录会员账号时只能下试看片段；登录会员账号后才能下完整版。要只下试看片段吗？`,
          okText: '只下试看片段'
        });
        if (!go) return;
        allowTrial = true;
      }
      await Kit.busy(downloadBtn, async () => {
        const r = await Kit.invoke('download', {
          items,
          album: source.kind === 'series' || source.kind === 'replay' ? source.title : '',
          quality: qualityEl.value,
          allowTrial
        });
        const msg = `已开始 ${r.started} 个任务${r.skipped && r.skipped.length ? `，跳过 ${r.skipped.length} ${unitOf(source)}已下载` : ''}`;
        Kit.toast(msg, 'ok', 2600);
        showTab('jobs');
      });
    });

    card.append(
      h('div', { class: 'migu-source-head' },
        coverOf(source),
        h('div', { class: 'migu-source-body' },
          h('div', { class: 'migu-source-title' }, source.title),
          h('div', { class: 'migu-source-meta' }, [
            source.kind === 'series' ? `${source.epsCount || source.items.length} 集`
              : source.kind === 'replay' ? `${source.items.length} 个回放`
                : source.kind === 'clip' ? `${source.items.length} 个片段`
                  : '单个视频',
            source.meta,
            source.url ? '' : ''
          ].filter(Boolean).join(' · ')),
          source.note ? h('div', { class: 'migu-source-note' }, source.note) : null)
      ),
      h('div', { class: 'migu-source-actions' },
        allCb,
        h('span', { class: 'kit-muted migu-source-count', style: { fontSize: '12px' } }, `已选 ${selectedCount(source)} / ${source.items.length} ${unitOf(source)}`),
        h('span', { class: 'kit-spacer' }),
        h('button', {
          class: 'kit-btn sm ghost',
          onClick: () => Kit.invoke('kit:open.external', { url: source.url }).catch(Kit.handleError)
        }, '原链接'),
        downloadBtn
      ),
      h('div', { class: 'migu-episodes' }, source.items.map((item) => episodeRow(source, item)))
    );
    updateSourceSummary(source, card);
    return card;
  }

  function renderResults(payload) {
    sources = (payload && payload.sources) || [];
    Kit.clear(resultsEl);
    if (!sources.length && !(payload && payload.errors && payload.errors.length)) {
      resultsEl.append(h('div', { class: 'kit-card migu-empty-hint' },
        '把咪咕视频的分享链接粘贴到上面的框里，点「解析」：',
        h('br'),
        '单集链接会解析出这一集；剧集链接会把所有集列出来，可以勾选想下的集数；',
        h('br'),
        '直播页（/p/live/…）会列出这场比赛已经上传的回放，以及右侧栏的【进球】【花絮】集锦片段。'));
      return;
    }
    for (const source of sources) resultsEl.append(sourceCard(source));
    const errors = (payload && payload.errors) || [];
    if (errors.length) {
      resultsEl.append(h('div', { class: 'kit-card migu-errors' },
        h('div', { class: 'kit-card-header' }, h('h2', null, '这些没解析成功')),
        errors.map((e) => h('div', { class: 'migu-error' },
          h('span', { class: 'migu-error-input', title: e.input || '' }, e.input || '（输入）'),
          h('span', null, e.message)))));
    }
  }

  async function doParse() {
    const text = inputEl.value.trim();
    if (!text) {
      Kit.toast('先把链接粘贴进来', 'warn', 1800);
      inputEl.focus();
      return;
    }
    await Kit.busy(Kit.$('#parseBtn'), async () => {
      const r = await Kit.invoke('parse', { text });
      renderResults(r);
      const total = (r.sources || []).reduce((s, x) => s + x.items.length, 0);
      if (total) Kit.toast(`解析到 ${r.sources.length} 个节目，共 ${total} 集`, 'ok', 2200);
      else if (!(r.errors || []).length) Kit.toast('没有解析到内容', 'warn', 2000);
      // 登录凭证服务器不认：取流只会给 480P，先把话说清楚
      if (r.account && r.account.tokenInvalid) {
        Kit.toast('登录凭证已失效：请点右上角「重新登录」后再下载，否则咪咕只会给 480P', 'warn', 8000);
        await renderAccount();
      } else if (r.account && r.account.loggedIn) {
        await renderAccount();
      }
    });
  }
  Kit.$('#parseBtn').addEventListener('click', doParse);

  // ---------------- 官网浏览 ----------------
  function firstUrl(text) {
    const m = String(text || '').match(/https?:\/\/[^\s"'<>]+/i);
    return m ? m[0] : '';
  }

  async function openBrowser(url) {
    try {
      const r = await Kit.invoke('browser.open', url ? { url } : {});
      Kit.toast(r && r.reused
        ? '官网浏览窗口已经打开，已切换过去'
        : '官网浏览窗口已打开：加载完后窗口顶部有地址栏和「同步登录」', 'ok', 4000);
    } catch (err) {
      Kit.handleError(err);
    }
  }
  Kit.$('#browseBtn').addEventListener('click', () => openBrowser(firstUrl(inputEl.value)));
  Kit.$('#openBrowser').addEventListener('click', () => openBrowser(''));
  Kit.$('#openBrowserDetail').addEventListener('click', () => {
    const url = (sources[0] && sources[0].url) || firstUrl(inputEl.value);
    if (!url) {
      Kit.toast('先解析一个链接，或把网址填进输入框', 'warn', 1800);
      return;
    }
    openBrowser(url);
  });
  Kit.on('browser.page', (p) => {
    const url = (p && p.url) || '';
    if (!url) return;
    showTab('parse');
    inputEl.value = url;
    doParse().catch(Kit.handleError);
  });


  Kit.$('#clearBtn').addEventListener('click', () => {
    inputEl.value = '';
    renderResults(null);
    inputEl.focus();
  });
  Kit.$('#pasteBtn').addEventListener('click', async (e) => {
    try {
      const text = await Kit.invoke('kit:clipboard.read');
      if (typeof text === 'string' && text.trim()) {
        inputEl.value = text.trim();
        Kit.toast('已粘贴剪贴板内容', 'ok', 1400);
      } else {
        Kit.toast('剪贴板里没有文字', 'warn', 1600);
      }
    } catch (err) {
      Kit.handleError(err);
    }
  });
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      doParse().catch(Kit.handleError);
    }
  });

  // ---------------- 下载管理 / 历史 ----------------
  jobs = await Kit.mountJobs(Kit.$('#jobs'), {
    emptyTitle: '还没有下载任务',
    emptyText: '在上面的「解析下载」里勾选选集并开始下载，进度会显示在这里。',
    onChange: (c) => {
      if (!jobCountEl) return;
      jobCountEl.textContent = c.active ? String(c.active) : '';
      jobCountEl.classList.toggle('kit-hidden', !c.active);
    }
  });

  await Kit.mountHistory(Kit.$('#history'));

  // ---------------- 设置 ----------------
  const nameTemplateEl = Kit.$('#nameTemplate');
  async function previewName() {
    try {
      const r = await Kit.invoke('namingPreview', { nameTemplate: nameTemplateEl.value });
      namePreviewEl.textContent = `示例：${r.sample}`;
    } catch (err) {
      /* 预览失败不打扰 */
    }
  }
  Kit.$('#previewBtn').addEventListener('click', () => previewName().catch(Kit.handleError));
  nameTemplateEl.addEventListener('input', () => {
    clearTimeout(previewName._t);
    previewName._t = setTimeout(() => previewName().catch(() => {}), 250);
  });

  await Kit.bindSettings(document.body, (settings, patch) => {
    if (patch && (patch.nameTemplate !== undefined || patch.outputFormat !== undefined)) previewName().catch(() => {});
  });
  await previewName().catch(() => {});

  const settingsLoginBtn = Kit.$('#settingsLoginBtn');
  if (settingsLoginBtn) {
    settingsLoginBtn.addEventListener('click', (e) => openLogin(e.currentTarget));
  }

  Kit.$('#tokenSave').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    await Kit.busy(btn, async () => {
      try {
        await Kit.invoke('login.paste', {
          userId: Kit.$('#tokenUid').value.trim(),
          userToken: Kit.$('#tokenValue').value.trim()
        });
        await renderAccount();
        Kit.$('#tokenValue').value = '';
        Kit.toast('凭证已保存，会员清晰度会用它取流', 'ok', 2400);
      } catch (err) {
        Kit.handleError(err);
      }
    });
  });

  renderQualityHint();
  await renderResults(null);
  await renderAccount().catch(() => {});
  window.__appReady = true;
})();
