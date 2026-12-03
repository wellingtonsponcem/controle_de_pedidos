/*
 * Área do Cliente do catálogo: login (WhatsApp + senha), dados/endereço salvos,
 * histórico de pedidos e pré-preenchimento do checkout.
 * Usa os helpers globais de catalogo-publico.js (state, showToast, escapeHtml, money, formatPhoneBR...).
 */
(function () {
  const TOKEN_KEY = 'bemavi_conta_token';
  const CONTA_KEY = 'bemavi_conta_perfil';

  const conta = {
    token: null,
    perfil: null,
    guestMode: 'login',
    tab: 'pedidos',
    voltarParaCheckout: false,
    // Depois de entrar ou editar os dados, o checkout é reescrito com os dados da conta.
    forcarPreenchimento: false
  };

  // ---------------------------------------------------------------- sessão
  function loadSession() {
    try {
      const token = localStorage.getItem(TOKEN_KEY);
      const perfil = JSON.parse(localStorage.getItem(CONTA_KEY) || 'null');
      const exp = Number(String(token || '').split('.')[2]);
      if (token && perfil && exp > Date.now()) {
        conta.token = token;
        conta.perfil = perfil;
      } else {
        clearSession();
      }
    } catch (e) {
      clearSession();
    }
  }

  function saveSession(token, perfil) {
    if (token) conta.token = token;
    conta.perfil = perfil;
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(CONTA_KEY, JSON.stringify(perfil));
    } catch (e) { /* armazenamento cheio/bloqueado: segue só em memória */ }
    renderHeader();
  }

  function clearSession() {
    conta.token = null;
    conta.perfil = null;
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(CONTA_KEY);
    } catch (e) { /* ignore */ }
  }

  async function api(method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (conta.token) headers.Authorization = `Bearer ${conta.token}`;
    const response = await fetch(`${API_BASE_URL}/api/conta${path || ''}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && conta.token && !(body && (body.acao === 'login' || body.acao === 'senha'))) {
      clearSession();
      renderHeader();
      renderView();
    }
    if (!response.ok) throw new Error(data.error || 'Não foi possível concluir agora.');
    return data;
  }

  // ------------------------------------------------------------- utilitários
  function onlyDigits(value) {
    return String(value || '').replace(/\D/g, '');
  }

  function formatCep(value) {
    const d = onlyDigits(value).slice(0, 8);
    return d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d;
  }

  // Mesmo formato de api/_conta_utils.ts → formatEnderecoConta (o servidor compara os dois).
  function formatEndereco(p) {
    if (!p || !p.logradouro) return '';
    const linha = [
      `${p.logradouro}${p.numero ? `, ${p.numero}` : ''}`,
      p.complemento || null,
      p.bairro || null,
      p.cep ? `CEP ${formatCep(p.cep)}` : null
    ].filter(Boolean).join(' - ');
    return p.referencia ? `${linha} (Ref.: ${p.referencia})` : linha;
  }

  function primeiroNome(nome) {
    return String(nome || '').trim().split(/\s+/)[0] || '';
  }

  function setMsg(el, text, ok) {
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || '';
    el.classList.toggle('text-error', !ok);
    el.classList.toggle('text-emerald-700', Boolean(ok));
  }

  function setBusy(button, busy, label) {
    if (!button) return;
    if (busy) {
      button.dataset.label = button.textContent;
      button.textContent = label || 'Aguarde...';
    } else if (button.dataset.label) {
      button.textContent = button.dataset.label;
    }
    button.disabled = busy;
  }

  // ------------------------------------------------------------- cabeçalho
  function renderHeader() {
    const label = document.getElementById('contaHeaderLabel');
    const btn = document.getElementById('contaHeaderBtn');
    if (label) label.textContent = conta.perfil ? primeiroNome(conta.perfil.nome) || 'Minha conta' : 'Entrar';
    if (btn) btn.setAttribute('aria-label', conta.perfil ? 'Minha conta' : 'Entrar na minha conta');
  }

  // ------------------------------------------------------------- navegação
  const originalNavigateTo = window.navigateTo;

  window.navigateTo = function (step) {
    const viewConta = document.getElementById('viewConta');
    if (step === 'conta') {
      conta.voltarParaCheckout = state.checkoutStep === 'identification';
      state.checkoutStep = 'conta';
      document.getElementById('viewCatalog').style.display = 'none';
      document.getElementById('viewCheckout').classList.add('hidden');
      document.getElementById('headerSearchBar')?.classList.add('hidden');
      viewConta?.classList.remove('hidden');
      renderView();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    viewConta?.classList.add('hidden');
    if (state.checkoutStep === 'conta') state.checkoutStep = 'cart';
    originalNavigateTo(step);
    if (step === 'identification') prefillCheckout();
  };

  window.toggleCheckoutView = function () {
    window.navigateTo(state.checkoutStep === 'identification' ? 'cart' : 'identification');
  };

  function renderView() {
    const guest = document.getElementById('contaGuest');
    const logged = document.getElementById('contaLogged');
    if (!guest || !logged) return;
    const isLogged = Boolean(conta.perfil);
    guest.classList.toggle('hidden', isLogged);
    logged.classList.toggle('hidden', !isLogged);
    if (isLogged) {
      document.getElementById('contaNomeTitulo').textContent = primeiroNome(conta.perfil.nome);
      fillPerfilForm();
      setTab(conta.tab);
    } else {
      setGuestMode(conta.guestMode);
    }
  }

  // ------------------------------------------------------- entrar / cadastro
  function setGuestMode(mode) {
    conta.guestMode = mode === 'cadastro' ? 'cadastro' : 'login';
    const isCadastro = conta.guestMode === 'cadastro';
    document.getElementById('contaCadastroFields').classList.toggle('hidden', !isCadastro);
    document.getElementById('contaEsqueciSenha').classList.toggle('hidden', isCadastro);
    document.getElementById('contaGuestSubmit').textContent = isCadastro ? 'Criar minha conta' : 'Entrar';
    document.getElementById('conta_senha').setAttribute('autocomplete', isCadastro ? 'new-password' : 'current-password');
    for (const [id, active] of [['contaTabLogin', !isCadastro], ['contaTabCadastro', isCadastro]]) {
      const tab = document.getElementById(id);
      tab.classList.toggle('bg-surface-container-lowest', active);
      tab.classList.toggle('shadow-sm', active);
      tab.classList.toggle('text-primary', active);
      tab.classList.toggle('text-on-surface-variant', !active);
      tab.setAttribute('aria-selected', String(active));
    }
    setMsg(document.getElementById('contaGuestError'), '');
  }

  async function submitGuest(event) {
    event.preventDefault();
    const isCadastro = conta.guestMode === 'cadastro';
    const errorEl = document.getElementById('contaGuestError');
    const button = document.getElementById('contaGuestSubmit');
    const telefone = document.getElementById('conta_telefone').value;
    const senha = document.getElementById('conta_senha').value;

    const digits = onlyDigits(telefone);
    if (digits.length < 10) return setMsg(errorEl, 'Informe seu WhatsApp com DDD.');
    if (senha.length < 6) return setMsg(errorEl, 'A senha precisa ter pelo menos 6 caracteres.');
    const body = isCadastro
      ? {
          acao: 'cadastro',
          nome: document.getElementById('conta_cad_nome').value,
          email: document.getElementById('conta_cad_email').value,
          telefone,
          senha
        }
      : { acao: 'login', telefone, senha };
    if (isCadastro && !body.nome.trim()) return setMsg(errorEl, 'Informe seu nome.');
    if (isCadastro && !isValidEmail(body.email)) return setMsg(errorEl, 'Informe um e-mail válido (a InfinitePay exige no pagamento).');

    setMsg(errorEl, '');
    setBusy(button, true, isCadastro ? 'Criando conta...' : 'Entrando...');
    try {
      const data = await api('POST', '', body);
      saveSession(data.token, data.conta);
      conta.forcarPreenchimento = true;
      document.getElementById('contaGuestForm').reset();
      showToast(isCadastro ? 'Conta criada! Complete seu endereço para agilizar os próximos pedidos.' : `Bem-vindo(a) de volta, ${primeiroNome(data.conta.nome)}!`);
      afterLogin(isCadastro);
    } catch (error) {
      setMsg(errorEl, error.message);
    } finally {
      setBusy(button, false);
    }
  }

  function afterLogin(isCadastro) {
    if (conta.voltarParaCheckout && state.carrinho.length > 0) {
      window.navigateTo('identification');
      return;
    }
    conta.tab = isCadastro ? 'dados' : 'pedidos';
    renderView();
  }

  function logout() {
    clearSession();
    renderHeader();
    conta.tab = 'pedidos';
    renderView();
    showToast('Você saiu da sua conta.');
  }

  // ------------------------------------------------------------------ abas
  function setTab(tab) {
    conta.tab = ['pedidos', 'dados', 'senha'].includes(tab) ? tab : 'pedidos';
    document.querySelectorAll('.conta-panel').forEach(panel => {
      panel.classList.toggle('hidden', panel.id !== `contaTab_${conta.tab}`);
    });
    document.querySelectorAll('.conta-tab').forEach(btn => {
      const active = btn.dataset.contaTab === conta.tab;
      btn.classList.toggle('bg-primary', active);
      btn.classList.toggle('text-on-primary', active);
      btn.classList.toggle('border-primary', active);
      btn.classList.toggle('text-on-surface-variant', !active);
      btn.setAttribute('aria-selected', String(active));
    });
    if (conta.tab === 'pedidos') loadPedidos();
  }

  // ------------------------------------------------------------ perfil
  function fillPerfilForm() {
    const p = conta.perfil || {};
    const set = (id, value) => { const el = document.getElementById(id); if (el) el.value = value || ''; };
    set('conta_nome', p.nome);
    set('conta_email', p.email);
    set('conta_cep', formatCep(p.cep));
    set('conta_municipio', p.municipio);
    set('conta_logradouro', p.logradouro);
    set('conta_numero', p.numero);
    set('conta_bairro', p.bairro);
    set('conta_complemento', p.complemento);
    set('conta_referencia', p.referencia);
    set('conta_senha_username', p.telefone);
    const tel = document.getElementById('conta_telefone_view');
    if (tel) tel.textContent = formatPhoneBR(p.telefone);
  }

  async function submitPerfil(event) {
    event.preventDefault();
    const msg = document.getElementById('contaPerfilMsg');
    const button = document.getElementById('contaPerfilSubmit');
    const val = id => document.getElementById(id).value;
    const cep = onlyDigits(val('conta_cep'));
    if (cep && cep.length !== 8) return setMsg(msg, 'CEP inválido (use 8 números).');
    if (!isValidEmail(val('conta_email'))) return setMsg(msg, 'Informe um e-mail válido (a InfinitePay exige no pagamento).');

    setBusy(button, true, 'Salvando...');
    setMsg(msg, '');
    try {
      const data = await api('PUT', '', {
        nome: val('conta_nome'),
        email: val('conta_email'),
        cep,
        municipio: val('conta_municipio'),
        logradouro: val('conta_logradouro'),
        numero: val('conta_numero'),
        bairro: val('conta_bairro'),
        complemento: val('conta_complemento'),
        referencia: val('conta_referencia')
      });
      saveSession(null, data.conta);
      conta.forcarPreenchimento = true;
      fillPerfilForm();
      document.getElementById('contaNomeTitulo').textContent = primeiroNome(data.conta.nome);
      setMsg(msg, 'Dados salvos! Eles já vêm preenchidos no seu próximo pedido.', true);
      if (conta.voltarParaCheckout && state.carrinho.length > 0) {
        showToast('Dados salvos! Voltando para o seu pedido...');
        setTimeout(() => window.navigateTo('identification'), 600);
      }
    } catch (error) {
      setMsg(msg, error.message);
    } finally {
      setBusy(button, false);
    }
  }

  // Busca a rua/bairro/cidade pelo CEP (ViaCEP, sem chave).
  async function lookupCep() {
    const cep = onlyDigits(document.getElementById('conta_cep').value);
    if (cep.length !== 8) return;
    try {
      const response = await fetch(`https://viacep.com.br/ws/${cep}/json/`);
      const data = await response.json();
      if (!data || data.erro) return;
      const set = (id, value) => {
        const el = document.getElementById(id);
        if (el && value && !el.value.trim()) el.value = value;
      };
      set('conta_logradouro', data.logradouro);
      set('conta_bairro', data.bairro);
      const municipio = document.getElementById('conta_municipio');
      if (municipio && [...municipio.options].some(o => o.value === data.localidade)) {
        municipio.value = data.localidade;
      }
      document.getElementById('conta_numero')?.focus();
    } catch (e) { /* sem internet ou ViaCEP fora: o cliente digita */ }
  }

  async function submitSenha(event) {
    event.preventDefault();
    const msg = document.getElementById('contaSenhaMsg');
    const button = document.getElementById('contaSenhaSubmit');
    const atual = document.getElementById('conta_senha_atual').value;
    const nova = document.getElementById('conta_senha_nova').value;
    if (nova.length < 6) return setMsg(msg, 'A nova senha precisa ter pelo menos 6 caracteres.');

    setBusy(button, true, 'Salvando...');
    setMsg(msg, '');
    try {
      const data = await api('POST', '', { acao: 'senha', senha_atual: atual, senha_nova: nova });
      saveSession(data.token, data.conta);
      document.getElementById('contaSenhaForm').reset();
      setMsg(msg, 'Senha trocada! Outros aparelhos conectados foram desconectados.', true);
    } catch (error) {
      setMsg(msg, error.message);
    } finally {
      setBusy(button, false);
    }
  }

  // ------------------------------------------------------------ pedidos
  const STATUS_STYLE = {
    Pendente: 'bg-amber-100 text-amber-800',
    Agendado: 'bg-sky-100 text-sky-800',
    Preparando: 'bg-sky-100 text-sky-800',
    Entregue: 'bg-emerald-100 text-emerald-800',
    Cancelado: 'bg-red-100 text-red-800',
    Rascunho: 'bg-surface-container text-on-surface-variant'
  };

  let ultimosPedidos = [];

  async function loadPedidos() {
    const list = document.getElementById('contaPedidosList');
    if (!list) return;
    list.innerHTML = '<div class="text-center py-8 text-on-surface-variant text-sm font-medium">Carregando seus pedidos...</div>';
    try {
      ultimosPedidos = await api('GET', '?pedidos=1');
      renderPedidos();
    } catch (error) {
      list.innerHTML = `<div class="text-center py-8 text-error text-sm font-semibold">${escapeHtml(error.message)}</div>`;
    }
  }

  function dataCurta(value) {
    if (!value) return '';
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  }

  function renderPedidos() {
    const list = document.getElementById('contaPedidosList');
    if (!ultimosPedidos.length) {
      list.innerHTML = `
        <div class="bg-surface-container-lowest border border-outline-variant rounded-2xl p-8 text-center">
          <span class="material-symbols-outlined text-primary text-[40px]">receipt_long</span>
          <p class="font-bold mt-2">Nenhum pedido por aqui ainda</p>
          <p class="text-sm text-on-surface-variant mt-1">Os pedidos pagos online com você logado aparecem nesta lista.</p>
          <button type="button" onclick="navigateTo('cart')" class="mt-4 px-5 py-2.5 rounded-xl font-bold text-sm text-on-primary bg-primary hover:brightness-110 transition">Ver catálogo</button>
        </div>`;
      return;
    }

    list.innerHTML = ultimosPedidos.map((pedido, index) => {
      const status = pedido.status || 'Pendente';
      const pago = pedido.pago
        ? `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800">Pago${pedido.meio_pagamento ? ` · ${escapeHtml(pedido.meio_pagamento)}` : ''}</span>`
        : (status === 'Cancelado' ? '' : '<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-800">Aguardando pagamento</span>');
      const itens = (pedido.itens || []).map(item => `
        <li class="flex justify-between gap-3">
          <span>${Number(item.quantidade)}x ${escapeHtml(item.nome)}${item.modelo ? ` <span class="text-on-surface-variant">(${escapeHtml(item.modelo)})</span>` : ''}</span>
          <span class="font-semibold whitespace-nowrap">${money.format(Number(item.preco_unitario) * Number(item.quantidade))}</span>
        </li>`).join('');
      const podeRepetir = (pedido.itens || []).some(item => item.disponivel);
      return `
        <article class="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5 shadow-sm">
          <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div>
              <p class="font-bold">Pedido de ${dataCurta(pedido.created_at)}</p>
              <p class="text-xs text-on-surface-variant">Entrega/retirada: ${dataCurta(pedido.data_agendada)} · ${escapeHtml(pedido.municipio_entrega || '')}</p>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <span class="px-2 py-0.5 rounded-full text-xs font-bold ${STATUS_STYLE[status] || STATUS_STYLE.Rascunho}">${escapeHtml(status)}</span>
              ${pago}
            </div>
          </div>
          <ul class="text-sm space-y-1 border-t border-outline-variant/40 pt-3">${itens}</ul>
          <div class="flex flex-wrap items-center justify-between gap-3 mt-3 pt-3 border-t border-outline-variant/40">
            <p class="text-sm">Total <span class="font-extrabold text-primary text-base ml-1">${money.format(Number(pedido.valor_total) || 0)}</span></p>
            ${podeRepetir ? `<button type="button" onclick="bemaviConta.repetirPedido(${index})" class="px-4 py-2 rounded-xl text-sm font-bold border border-primary text-primary hover:bg-primary hover:text-on-primary transition flex items-center gap-1"><span class="material-symbols-outlined text-[18px]">replay</span> Pedir de novo</button>` : ''}
          </div>
        </article>`;
    }).join('');
  }

  function repetirPedido(index) {
    const pedido = ultimosPedidos[index];
    if (!pedido) return;
    let adicionados = 0;
    let indisponiveis = 0;
    for (const item of pedido.itens || []) {
      const produto = state.produtos.find(p => p.id === item.produto_id);
      if (!produto || !item.disponivel) { indisponiveis += 1; continue; }
      const qtd = Math.max(1, Number(item.quantidade) || 1);
      changeCartQty(produto.id, 1);
      if (qtd > 1) changeCartQty(produto.id, qtd - 1);
      adicionados += 1;
    }
    if (!adicionados) {
      showToast('Esses produtos não estão disponíveis no momento.');
      return;
    }
    showToast(indisponiveis ? 'Itens adicionados (alguns não estão mais disponíveis).' : 'Itens adicionados ao carrinho!');
    window.navigateTo('identification');
  }

  // ---------------------------------------------------- checkout preenchido
  function prefillCheckout() {
    const banner = document.getElementById('contaCheckoutBanner');
    const p = conta.perfil;
    if (banner) {
      banner.classList.remove('hidden');
      banner.innerHTML = p
        ? `<span class="material-symbols-outlined text-primary">verified_user</span>
           <span class="flex-1">Pedindo como <strong>${escapeHtml(p.nome)}</strong>. Dados preenchidos da sua conta.</span>
           <button type="button" onclick="navigateTo('conta'); bemaviConta.setTab('dados')" class="font-bold text-primary hover:underline whitespace-nowrap">Editar</button>`
        : `<span class="material-symbols-outlined text-primary">account_circle</span>
           <span class="flex-1">Tem conta? Entre e seus dados vêm preenchidos.</span>
           <button type="button" onclick="navigateTo('conta')" class="font-bold text-primary hover:underline whitespace-nowrap">Entrar / criar conta</button>`;
    }
    if (!p) return;

    const force = conta.forcarPreenchimento;
    conta.forcarPreenchimento = false;
    const fill = (id, value) => {
      const el = document.getElementById(id);
      if (el && value && (force || !el.value.trim())) el.value = value;
    };
    fill('public_nome', p.nome);
    fill('public_telefone', formatPhoneBR(p.telefone));
    fill('infinitepay_email', p.email);
    fill('public_endereco', formatEndereco(p));

    const municipio = document.getElementById('public_municipio');
    if (municipio && p.municipio && (force || municipio.dataset.contaPreenchido !== '1')) {
      municipio.value = p.municipio;
      municipio.dataset.contaPreenchido = '1';
      municipio.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  // ---------------------------------------------------------------- init
  async function refreshPerfil() {
    if (!conta.token) return;
    try {
      const data = await api('GET', '');
      saveSession(null, data.conta);
    } catch (e) { /* offline: mantém o perfil salvo localmente */ }
  }

  function init() {
    loadSession();
    renderHeader();
    document.getElementById('contaGuestForm')?.addEventListener('submit', submitGuest);
    document.getElementById('contaPerfilForm')?.addEventListener('submit', submitPerfil);
    document.getElementById('contaSenhaForm')?.addEventListener('submit', submitSenha);
    document.getElementById('conta_cep')?.addEventListener('input', (e) => {
      e.target.value = formatCep(e.target.value);
      if (onlyDigits(e.target.value).length === 8) lookupCep();
    });
    const tel = document.getElementById('conta_telefone');
    tel?.addEventListener('input', () => { tel.value = formatPhoneBR(tel.value); });
    refreshPerfil();
    if (window.location.hash === '#conta') window.navigateTo('conta');
  }

  window.bemaviConta = {
    getToken: () => conta.token,
    getPerfil: () => conta.perfil,
    setGuestMode,
    setTab,
    logout,
    repetirPedido
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
