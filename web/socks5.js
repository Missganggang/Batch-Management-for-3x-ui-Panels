(function() {
  'use strict';
  const base = '/api/socks5';
  const pageSize = 12;
  const threeDays = 72 * 60 * 60 * 1000;
  function excelRows(text) {
    // Excel quotes fields containing newlines, tabs or literal quotes.
    const rows = [];
    let cells = [], value = '', quoted = false, closed = false, line = 1, start = 1;
    const source = text.replace(/^\uFEFF/u,'').replace(/\r\n?/g,'\n');
    for (let pos=0;pos<source.length;pos++) {
      const ch = source[pos];
      if (quoted) {
        if (ch==='"' && source[pos+1]==='"') {value+='"';pos++;}
        else if (ch==='"') {quoted=false;closed=true;}
        else {value+=ch;if(ch==='\n') line++;}
      } else if (ch==='\t' || ch==='\n') {
        cells.push(value);value='';closed=false;
        if (ch==='\n') {rows.push({line:start,cells});cells=[];start=++line;}
      } else if (closed) {
        throw Error(`第 ${start} 行的单元格引号后请用制表符分列。`);
      } else if (ch==='"' && !value) {
        quoted=true;
      } else {
        value+=ch;
      }
    }
    if (quoted) throw Error(`第 ${start} 行的单元格缺少右引号。`);
    cells.push(value);rows.push({line:start,cells});
    const data = rows.filter(row=>row.cells.some(cell=>cell.trim()));
    const first = data[0]?.cells.map(cell=>cell.trim().toLowerCase());
    if (first && /^(socks5|sk5)(\s*地址)?$/.test(first[0]) && first[1]==='到期时间') data.shift();
    return data;
  }
  function addressRows(text) {
    return text.split(/\r\n?|\n/).map((value,index)=>({line:index+1,cells:[value.trim()]})).filter(row=>row.cells[0]);
  }
  function readImportRow(row, common) {
    const [socks5, expiry='', platform='', note=''] = row.cells.map(value=>value.trim());
    if (!socks5) throw Error('缺少 SOCKS5 地址。');
    if (common) return {socks5,...common};
    if (row.cells.length<2 || row.cells.length>4) throw Error('请按 SOCKS5、到期时间、购买平台、备注的顺序粘贴 2 至 4 列。');
    if (!expiry) throw Error('缺少到期时间。');
    const expiryTime = window.Lines.parseLocalExpiryValue(expiry);
    return {socks5,expiryTime,platform,note};
  }
  const scopes = [
    ['all', '全部代理', 'cable'], ['valid', '正常', 'circle-check'],
    ['soon', '3 天内到期', 'calendar-clock'], ['expired', '已到期', 'clock']
  ];
  function statusOf(expiry, now) {
    if (expiry <= now) return 'expired';
    if (expiry <= now + threeDays) return 'soon';
    return 'valid';
  }
  function address(item) {
    return (item.host.includes(':') && !item.host.startsWith('[') ? `[${item.host}]` : item.host) + ':' + item.port;
  }
  const dateFormat = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});

  async function render(host, ctx, wf) {
    const {esc,icon} = ctx;
    const root = document.createElement('div');
    root.className = 'wf-page sk-page';
    host.replaceChildren(root);
    root.innerHTML = `<div class="wf-heading"><h1>第三方 SK5 管理</h1><div class="wf-actions">
      <button class="wf-button" data-act="refresh">${icon('refresh-cw')}刷新</button>
      <button class="wf-button" data-act="import">${icon('layers')}批量添加</button>
      <button class="wf-button wf-primary" data-act="add">${icon('plus')}添加 SOCKS5</button></div></div>
      <div class="sk-scopes" role="group" aria-label="按到期状态筛选">${scopes.map(([key,label,glyph])=>`
        <button type="button" data-scope="${key}" aria-pressed="${key==='all'}"><span>${icon(glyph)}${label}</span><strong>—</strong></button>`).join('')}</div>
      <div class="wf-banners" role="alert" data-errors></div><section class="wf-surface">
      <div class="wf-subhead"><div class="wf-row"><h2>代理列表</h2><span class="wf-count" data-count></span></div>
      <span class="wf-count">按到期时间排序</span></div>
      <div class="wf-toolbar sk-toolbar"><label class="wf-search">${icon('search')}<input type="search" data-query placeholder="搜索地址、平台或备注" aria-label="搜索地址、平台或备注"></label>
      <select class="wf-select" data-platform aria-label="按购买平台筛选"><option value="">全部平台</option></select></div>
      <div class="sk-selected" data-selection hidden><strong data-selected-count></strong>
      <button class="wf-button" data-act="expiry">${icon('calendar-days')}改期 / 续期</button>
      <button class="wf-button" data-act="notes">${icon('pencil')}修改备注</button>
      <button class="wf-button wf-danger-link" data-act="delete">${icon('trash-2')}删除</button>
      <button class="wf-link" data-act="clear">取消选择</button></div>
      <div data-list><p class="wf-loading">正在读取代理…</p></div><div data-pages></div></section>`;
    const $ = selector => root.querySelector(selector);
    const selected = new Set();
    let rows = [], visible = [], platforms = [], page = 0, scope = 'all', clockOffset = 0, generation = 0, timer;
    const itemUrl = id => `${base}/${encodeURIComponent(id)}`;
    const active = () => root.isConnected;
    function stopTimer() { clearTimeout(timer); }
    window.addEventListener('hashchange', stopTimer, {once:true});

    function selectionView() {
      $('[data-selection]').hidden = !selected.size;
      $('[data-selected-count]').textContent = `已选 ${selected.size} 条`;
      const all = $('[data-all]');
      if (all) {
        const count = visible.filter(r=>selected.has(r.id)).length;
        all.checked = count > 0 && count === visible.length;
        all.indeterminate = count > 0 && count < visible.length;
      }
      root.querySelectorAll('[data-select-id]').forEach(box=>{ box.checked = selected.has(box.dataset.selectId); });
    }
    function draw() {
      if (!active()) return;
      stopTimer();
      const now = Date.now() + clockOffset;
      const query = $('[data-query]').value.trim().toLowerCase();
      const platform = $('[data-platform]').value;
      const matches = rows.filter(item =>
        (!platform || `p:${item.platform}` === platform) &&
        (!query || [address(item),item.platform,item.note].some(value=>String(value||'').toLowerCase().includes(query)))
      );
      const counts = {all:matches.length,valid:0,soon:0,expired:0};
      for (const item of matches) counts[statusOf(item.expiryTime,now)]++;
      root.querySelectorAll('[data-scope]').forEach(btn=>{
        btn.setAttribute('aria-pressed',String(btn.dataset.scope === scope));
        btn.querySelector('strong').textContent = counts[btn.dataset.scope];
      });
      const entries = matches.filter(item => scope === 'all' || statusOf(item.expiryTime,now) === scope);
      const entryIds = new Set(entries.map(item=>item.id));
      for (const id of selected) if (!entryIds.has(id)) selected.delete(id);
      const pages = Math.max(1,Math.ceil(entries.length/pageSize));
      page = Math.min(page,pages-1);
      visible = entries.slice(page*pageSize,(page+1)*pageSize);
      $('[data-count]').textContent = `共 ${entries.length} 条`;
      const tr = visible.map(item=>{
        const status = statusOf(item.expiryTime,now);
        const label = {valid:'正常',soon:'3 天内到期',expired:'已到期'}[status];
        return `<tr data-id="${esc(item.id)}"><td><input type="checkbox" data-select-id="${esc(item.id)}" aria-label="选择 ${esc(address(item))}"></td>
          <td><div class="sk-address"><span class="wf-entity-icon">${icon('cable')}</span><strong>${esc(address(item))}</strong></div></td>
          <td>${esc(item.platform || '未填写')}</td><td><time>${esc(dateFormat.format(item.expiryTime))}</time></td>
          <td><span class="wf-badge sk-state-${status}"><i></i>${label}</span></td>
          <td class="sk-note" title="${esc(item.note || '')}">${esc(item.note || '—')}</td>
          <td><div class="wf-panel-actions"><button class="wf-link" data-act="edit">编辑</button>
          <button class="wf-link" data-act="copy" title="复制完整 SOCKS5 地址">复制</button>
          <button class="wf-link" data-act="test" title="测试 SOCKS5 握手与认证">测试</button></div></td></tr>`;
      }).join('');
      $('[data-list]').innerHTML = tr ? `<div class="wf-table-wrap"><table class="wf-table"><thead><tr><th><input type="checkbox" data-all aria-label="选择本页全部代理"></th><th>SOCKS5 地址</th><th>购买平台</th><th>到期时间</th><th>状态</th><th>备注</th><th>操作</th></tr></thead><tbody>${tr}</tbody></table></div>`
        : `<div class="wf-empty"><span class="wf-empty-icon">${icon(rows.length?'search':'cable')}</span><p>${rows.length?'没有符合条件的代理':'还没有第三方 SOCKS5 代理'}</p>
          <button class="wf-link" data-act="${rows.length?'reset':'add'}">${rows.length?'清除筛选':'添加 SOCKS5'}</button></div>`;
      $('[data-pages]').innerHTML = entries.length ? `<div class="wf-pagination"><span>第 ${page+1} / ${pages} 页</span><div class="wf-row">
        <button class="wf-icon-button" data-act="prev" aria-label="上一页" ${page===0?'disabled':''}>${icon('chevron-left')}</button>
        <button class="wf-icon-button" data-act="next" aria-label="下一页" ${page+1===pages?'disabled':''}>${icon('chevron-right')}</button></div></div>` : '';
      selectionView();
      // A tab left open overnight should reflect an expiry without another API call.
      let next = Infinity;
      for (const item of rows) {
        for (const boundary of [item.expiryTime-threeDays,item.expiryTime]) {
          if (boundary>now && boundary<next) next=boundary;
        }
      }
      if (Number.isFinite(next)) timer = setTimeout(draw, Math.min(next-now+1,2147483647));
    }

    async function load() {
      const token = ++generation;
      ctx.onSync?.(true);
      $('[data-act=refresh]').disabled = true;
      try {
        const res = await ctx.api(base);
        if (!active() || token!==generation) return;
        clockOffset = res.now-Date.now();
        rows = res.items;
        const select = $('[data-platform]'), previous = select.value;
        platforms = [...new Set(rows.map(r=>r.platform).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
        const options = platforms.map(p=>`<option value="p:${esc(p)}">${esc(p)}</option>`).join('');
        select.innerHTML = '<option value="">全部平台</option>' + options + (rows.some(r=>!r.platform)?'<option value="p:">未填写平台</option>':'');
        select.value = previous;
        if (select.selectedIndex<0) select.value='';
        $('[data-errors]').replaceChildren();
        draw();
        ctx.onSync?.(false);
      } catch(error) {
        if (!active() || token!==generation) return;
        ctx.onSync?.(false,error.message);
        $('[data-errors]').innerHTML = `<div class="wf-alert">${esc(error.message)} <button class="wf-link" data-act="refresh">重新读取</button></div>`;
        if (!rows.length) {
          $('[data-list]').innerHTML = '<p class="wf-empty">代理列表读取失败</p>';
          $('[data-pages]').replaceChildren();
        }
        throw error;
      } finally {
        if (active() && token===generation) $('[data-act=refresh]').disabled = false;
      }
    }

    function noteControl(value) {
      return wf.field('备注（可选）',`<textarea name="note" maxlength="2048" rows="3" placeholder="客户、用途或订单号">${esc(value || '')}</textarea>`);
    }
    function showForm(title,glyph,fields,submit,handler) {
      const body = `<form id="wf-form" class="wf-form">${fields}<div class="wf-inline-error" role="alert"></div></form>`;
      const dialog = wf.modal(ctx,title,glyph,body,wf.submitFooter(submit));
      wf.bindForm(dialog,async form=>{
        const message = await handler(form);
        dialog.close();
        ctx.toast(message);
        if (active()) await load().catch(()=>{});
      });
      return dialog;
    }
    function platformInput(value) {
      return wf.field('购买平台（可选）',`<input name="platform" list="sk-platforms" maxlength="80" value="${esc(value || '')}" placeholder="输入或选择平台"><datalist id="sk-platforms">${platforms.map(p=>`<option value="${esc(p)}"></option>`).join('')}</datalist>`);
    }
    function sharedFields(form) {
      return {platform:form.elements.platform.value.trim(),note:form.elements.note.value.trim(),expiryTime:window.Lines.parseLocalExpiry(form.elements.expiry)};
    }
    function importDialog() {
      const fields = wf.field('录入方式',`<select name="mode"><option value="shared">每行一个地址 · 共用到期时间</option><option value="excel">从 Excel 粘贴 · 每条单独设置</option></select>`)
        + `<label class="wf-field"><span data-input-label>SOCKS5 地址（每行一条）</span><textarea name="addresses" class="wf-code" rows="6" required autocomplete="off" spellcheck="false"></textarea></label>
           <small class="wf-hint" data-input-hint></small><output class="wf-count" data-row-count aria-live="polite"></output>
           <fieldset data-shared class="sk-shared">${wf.expiryField(null,true,true)}${platformInput('')}${noteControl('')}</fieldset>`;
      const dialog = showForm('批量添加 SOCKS5','layers',fields,'批量添加',async form=>{
        const common = form.elements.mode.value==='shared' ? sharedFields(form) : null;
        const rows = importRows();
        if (!rows.length || rows.length>500) throw Error('请填写 1 至 500 条记录。');
        const items = rows.map(row=>{
          try { return readImportRow(row,common); }
          catch (error) { throw Error(`第 ${row.line} 行：${error.message}`); }
        });
        try {
          await ctx.api(`${base}/import`,{method:'POST',body:{items}});
        } catch(error) {
          // The server numbers submitted items. Translate back to original input lines.
          const match = /^第\s*(\d+)\s*行[：:]\s*(.*)$/s.exec(error.message);
          const row = match && rows[Number(match[1])-1];
          if (row) throw Error(`第 ${row.line} 行：${match[2]}`);
          throw error;
        }
        return `已添加 ${items.length} 条代理`;
      });
      const form = dialog.querySelector('form'), {mode,addresses} = form.elements;
      wf.bindExpiryPicker(form);
      function importRows() {return (mode.value==='excel' ? excelRows : addressRows)(addresses.value);}
      function preview() {
        const count = form.querySelector('[data-row-count]');
        const inlineError=form.querySelector('.wf-inline-error');
        const submit = dialog.querySelector('[data-wf-submit]');
        inlineError.textContent='';
        try {
          const rows=importRows();
          count.textContent=`已识别 ${rows.length} 条记录 · 最多 500 条`;
          if (rows.length>500) throw Error('每次最多添加 500 条。');
          submit.disabled=!rows.length;
        } catch(error) {
          inlineError.textContent=error.message;
          count.textContent='请检查粘贴的内容';
          submit.disabled=true;
        }
      }
      function showMode() {
        const excel=mode.value==='excel';
        const group=form.querySelector('[data-shared]');
        group.disabled=group.hidden=excel;
        form.querySelector('[data-input-label]').textContent=excel?'Excel 表格内容':'SOCKS5 地址（每行一条）';
        form.querySelector('[data-input-hint]').textContent=excel
          ? '按 SOCKS5、到期时间、购买平台、备注顺序复制单元格。支持带表头，后两列可留空。日期按当前设备时区读取。'
          : '支持主机:端口、主机:端口:账号:密码和 socks5:// 地址。所有记录共用下方的到期时间、平台和备注。';
        addresses.placeholder=excel?'SOCKS5\t到期时间\t购买平台\t备注\nproxy.example.com:1080\t2027-04-22 12:36:10\t平台 A\t订单号'
          :'proxy-a.example.com:1080:账号:密码\nproxy-b.example.com:1080';
        preview();
      }
      addresses.oninput=preview;
      mode.onchange=showMode;
      showMode();
    }
    async function editor(summary) {
      let item;
      if (summary) {
        item = (await ctx.api(itemUrl(summary.id))).item;
        if (!active()) return;
      }
      const proxyInput = item
        ? `<input name="socks5" maxlength="4096" required autocomplete="off" spellcheck="false" value="${esc(item.socks5)}">`
        : '<textarea name="socks5" rows="3" required autocomplete="off" spellcheck="false" placeholder="proxy.example.com:1080:账号:密码"></textarea>';
      const fields = wf.field('SOCKS5 地址（必填）',proxyInput,item?'支持主机:端口、主机:端口:账号:密码和 socks5:// 地址。':'每行一个地址，支持主机:端口、主机:端口:账号:密码和 socks5:// 地址。多条记录共用下方的到期时间、平台及备注。')
        + wf.expiryField(item?.expiryTime,true,true)
        + platformInput(item?.platform)
        + noteControl(item?.note);
      const dialog = showForm(item?'编辑 SOCKS5':'添加 SOCKS5','cable',fields,item?'保存修改':'添加',async form=>{
        const fields = sharedFields(form);
        const raw = form.elements.socks5.value.trim();
        if (!raw || !fields.expiryTime) throw Error('请填写 SOCKS5 地址和到期时间。');
        if (item) {
          await ctx.api(itemUrl(item.id),{method:'PUT',body:{...fields,socks5:raw,revision:item.revision}});
          return '代理资料已保存';
        }
        const items = raw.split(/\r?\n/).map(line=>line.trim()).filter(Boolean).map(socks5=>({...fields,socks5}));
        if (items.length>500) throw Error('每次最多添加 500 条代理。');
        if (items.length===1) await ctx.api(base,{method:'POST',body:items[0]});
        else await ctx.api(`${base}/import`,{method:'POST',body:{items}});
        return `已添加 ${items.length} 条代理`;
      });
      wf.bindExpiryPicker(dialog.querySelector('form'));
    }
    function bulk(action) {
      const entries = rows.filter(item=>selected.has(item.id));
      if (!entries.length) return;
      const titles = {notes:'修改备注',expiry:'改期 / 续期',delete:'删除代理'};
      const targets = entries.map(({id,revision})=>({id,revision}));
      let fields = `<details class="wf-client-scope"><summary>查看选中的 ${entries.length} 条代理</summary><ul class="wf-delete-targets wf-edit-targets">${entries.map(r=>`<li>${esc(address(r))} · ${esc(r.platform||'未填写平台')}</li>`).join('')}</ul></details>`;
      if (action==='delete') fields += '<p>删除后将从第三方 SK5 管理中移除这些记录。</p>';
      if (action==='notes') fields += noteControl(entries.length===1 ? entries[0].note : '') + '<p class="wf-hint">新备注将替换所选记录的原备注，留空可清除。</p>';
      if (action==='expiry') {
        fields += wf.field('调整方式',`<select name="period">${[1,2,3,6,12].map(n=>`<option value="${n}">${n===12?'延长 1 年':`延长 ${n} 个月`}</option>`).join('')}
          <option value="days">自定义天数</option><option value="exact">指定到期时间</option></select>`)
          + '<p class="wf-hint" data-relative-hint>有效代理从原到期时间续期，已到期代理从现在续期。</p>'
          + '<div data-days hidden>'+wf.field('延长天数','<input name="days" type="number" min="1" step="1" placeholder="例如 30" disabled>')+'</div>'
          + '<fieldset class="sk-exact" data-exact hidden disabled>'+wf.expiryField(entries.length===1?entries[0].expiryTime:0,true,true)+'</fieldset>';
      }
      const dialog = showForm(titles[action],action==='delete'?'trash-2':action==='notes'?'pencil':'calendar-days',fields,action==='delete'?`删除 ${entries.length} 条`:'保存',async form=>{
        const data = {action,targets};
        if (action==='notes') data.note=form.elements.note.value.trim();
        if (action==='expiry') {
          const period=form.elements.period.value;
          if (period==='exact') data.expiryTime=window.Lines.parseLocalExpiry(form.elements.expiry);
          else if (period==='days') data.days=Number(form.elements.days.value);
          else {
            data.months=Number(period);
            data.offsetMinutes=-new Date().getTimezoneOffset();
          }
        }
        await ctx.api(`${base}/batch`,{method:'POST',body:data});
        selected.clear();
        return `已${{notes:'更新备注',expiry:'更新有效期',delete:'删除'}[action]}，共 ${targets.length} 条`;
      });
      if (action==='delete') dialog.querySelector('[data-wf-submit]').classList.replace('wf-primary','wf-danger');
      if (action==='expiry') {
        const form=dialog.querySelector('form');
        wf.bindExpiryPicker(form);
        form.elements.period.onchange=()=>{
          const mode=form.elements.period.value;
          form.querySelector('[data-exact]').hidden=form.querySelector('[data-exact]').disabled=mode!=='exact';
          form.querySelector('[data-days]').hidden=form.elements.days.disabled=mode!=='days';
          form.elements.days.required=mode==='days';
          form.querySelector('[data-relative-hint]').hidden=mode==='exact';
        };
      }
    }
    async function copy(item) {
      const text=(await ctx.api(itemUrl(item.id))).item.socks5;
      if (!active()) return;
      try {
        await navigator.clipboard.writeText(text);
        ctx.toast('已复制完整 SOCKS5 地址');
      } catch {
        const dialog = wf.modal(ctx,'复制 SOCKS5 地址','copy','<textarea class="wf-copy-links" readonly aria-label="完整 SOCKS5 地址"></textarea>',
          '<button class="wf-button wf-primary" data-wf-close>完成</button>');
        const input=dialog.querySelector('textarea');
        input.value=text;input.focus();input.select();
      }
    }

    $('[data-query]').oninput = () => { page=0;selected.clear();draw(); };
    $('[data-platform]').onchange = () => { page=0;selected.clear();draw(); };
    root.addEventListener('change',event=>{
      const cb=event.target;
      if (cb.matches('[data-all]')) {
        for (const item of visible) {
          if (cb.checked) selected.add(item.id); else selected.delete(item.id);
        }
      } else if (cb.matches('[data-select-id]')) {
        if (cb.checked) selected.add(cb.dataset.selectId); else selected.delete(cb.dataset.selectId);
      } else return;
      selectionView();
    });
    root.addEventListener('click',async event=>{
      const btn=event.target.closest('button');
      if (!btn || btn.disabled) return;
      if (btn.dataset.scope) {
        scope=btn.dataset.scope;page=0;selected.clear();draw();return;
      }
      const item=rows.find(r=>r.id===btn.closest('tr')?.dataset.id);
      try {
        switch(btn.dataset.act) {
          case 'refresh': return await load();
          case 'prev': page=Math.max(0,page-1); return draw();
          case 'next': page++; return draw();
          case 'clear': selected.clear(); return selectionView();
          case 'reset':
            $('[data-query]').value='';$('[data-platform]').value='';scope='all';page=0;selected.clear();return draw();
          case 'add': return await editor();
          case 'import': return importDialog();
          case 'edit': btn.disabled=true;return await editor(item);
          case 'copy': btn.disabled=true;return await copy(item);
          case 'test': {
            btn.disabled=true;btn.textContent='测试中…';
            const result=await ctx.api(`${itemUrl(item.id)}/test`,{method:'POST'});
            btn.textContent=`${result.latencyMs} ms`;
            ctx.toast(`${address(item)} 握手与认证成功，耗时 ${result.latencyMs} ms`);return;
          }
          case 'expiry': case 'notes': case 'delete': return bulk(btn.dataset.act);
        }
      } catch(error) {
        if (btn.dataset.act==='test') btn.textContent='重试测试';
        ctx.toast(error.message,'error');
      } finally {
        if (['edit','copy','test'].includes(btn.dataset.act)) btn.disabled=false;
      }
    });
    return load();
  }
  window.Socks5={render};
})();
