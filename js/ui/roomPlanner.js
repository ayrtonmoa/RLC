// js/ui/roomPlanner.js - SmartRoom: layout dos racks + auto-otimizacao

const UI_RoomPlanner = {
  // Instância PRÓPRIA de simulação — antes era o singleton global SimState, compartilhado
  // com o Inventário. Agora cada aba tem a sua: mexer numa não afeta a outra.
  sim: criarSimState(),
  _plannerMode: 'atual',
  _selectedSlot: null,
  _acoesExpandido: false,

  // Teto de poder da sala: o Auto-Otimizar não monta uma sala que passe desse total
  // (serve pra segurar a liga — cada liga tem um power goal, ver leagueData em
  // farmCalculator.js). Internamente tudo é GH/s, que é a unidade de miner.power e de
  // powerData.current_power em toda a base (por isso o *1e9 na hora de exibir).
  _UNIDADES_POWER: { GH: 1, TH: 1e3, PH: 1e6, EH: 1e9, ZH: 1e12, YH: 1e15 },
  _limitePower: null,
  _limiteInfo: null,

  // Modo do Auto-Otimizar.  São dois objetivos legítimos e opostos:
  //   'preservar' — miner já instalada não sai do lugar por valor, só o teto de poder pode
  //                 tirá-la.  Gera pouquíssima ação pra executar no jogo, bom pra ajustar
  //                 a liga sem desmontar a sala que já está pronta.
  //   'maximo'    — tudo compete por valor, instalada e inventário no mesmo saldo.  Extrai
  //                 o máximo de poder possível, ao custo de mandar remontar meia sala.
  //   'trocar':     parte da sala atual e só aceita troca de uma miner da sala por uma do
  //                 inventário que aumente o poder.  Nada muda de rack.
  // Sem essa escolha o app impunha 'preservar' a todo mundo, o que sabota justamente quem
  // abre o SmartRoom pra descobrir o teto do que a coleção dele consegue alcançar.
  _MODO_PADRAO: 'maximo',
  _modoOtimizacao: null,

  _carregarModo: function() {
    if (this._modoOtimizacao) return this._modoOtimizacao;
    try {
      const salvo = localStorage.getItem('smartroom_modo_otimizacao');
      this._modoOtimizacao = (salvo === 'preservar' || salvo === 'maximo' || salvo === 'trocar') ? salvo : this._MODO_PADRAO;
    } catch {
      this._modoOtimizacao = this._MODO_PADRAO;
    }
    return this._modoOtimizacao;
  },

  setModoOtimizacao: function(modo) {
    if (modo !== 'preservar' && modo !== 'maximo' && modo !== 'trocar') return;
    this._modoOtimizacao = modo;
    try { localStorage.setItem('smartroom_modo_otimizacao', modo); } catch {}
    this._rerender();
  },

  // Atalho usado nos pontos de ancoragem espalhados pelo algoritmo.
  _preservandoInstaladas: function() {
    return this._carregarModo() === 'preservar';
  },

  // Unidade inicial na escala do poder de quem está usando: com 635 EH/s na conta, abrir o
  // seletor em "PH/s" é convite pra digitar 300 pensando em EH e capar a sala em 0.3 EH.
  // Só vale como palpite inicial — assim que o usuário salva qualquer limite, a escolha dele manda.
  _unidadePadrao: function() {
    const user = (typeof State !== 'undefined' && State.getUserData) ? State.getUserData() : null;
    const poder = user && user.powerData ? (user.powerData.current_power || 0) : 0;
    const escalas = Object.entries(this._UNIDADES_POWER).sort((a, b) => b[1] - a[1]);
    for (const [nome, fator] of escalas) {
      if (poder >= fator) return nome;
    }
    return 'PH';
  },

  _carregarLimite: function() {
    if (this._limitePower) return this._limitePower;
    try {
      const raw = localStorage.getItem('smartroom_power_limit');
      this._limitePower = raw ? JSON.parse(raw) : { valor: '', unidade: this._unidadePadrao() };
    } catch {
      this._limitePower = { valor: '', unidade: this._unidadePadrao() };
    }
    return this._limitePower;
  },

  _limiteEmGH: function() {
    const lim = this._carregarLimite();
    const v = parseFloat(lim.valor);
    if (!isFinite(v) || v <= 0) return null;
    return v * (this._UNIDADES_POWER[lim.unidade] || 1);
  },

  // Quanto do poder total NÃO conta pra liga: temp + hamster_expedition_bonus_power (ver
  // Utils.poderTemporario — o hamster é um campo separado da API, não soma dentro de temp,
  // e ignorá-lo já subestimou o desconto em ~146 Eh/s numa conta real).
  _descontoDeLiga: function() {
    const pd = (typeof State !== 'undefined' && State.getUserData) ? (State.getUserData() || {}).powerData : null;
    if (!pd || typeof Utils === 'undefined' || typeof Utils.poderTemporario !== 'function') return 0;
    return Utils.poderTemporario(pd);
  },

  // O teto que o usuário digita vale pro poder que decide a liga, mas todo o algoritmo de
  // corte raciocina em poder TOTAL (_calcularPoderEstimado ancora no current_power). Como
  //   liga = total - desconto,  exigir  liga <= limite  é o mesmo que  total <= limite + desconto.
  // Então basta deslocar o teto: nenhuma linha do corte muda, e a conversão fica só aqui
  // pra o status e a otimização nunca compararem contra tetos diferentes.
  _tetoEmPoderTotal: function() {
    const limite = this._limiteEmGH();
    if (!limite) return null;
    return limite + this._descontoDeLiga();
  },

  // Salva sem re-renderizar de propósito: o onchange do input dispara no blur, e blur
  // acontece justamente quando o usuário clica no "Auto-Otimizar" — re-renderizar aqui
  // destruiria o botão antes do clique chegar nele.
  setLimitePower: function(valor, unidade) {
    const lim = this._carregarLimite();
    if (valor !== undefined) lim.valor = valor;
    if (unidade !== undefined) lim.unidade = unidade;
    // Mexeu no número na mão, o teto deixa de ser "o da liga X" — quem escolhe pela liga
    // remarca isso logo depois de chamar este método.
    this._limiteLigaEscolhida = null;
    try { localStorage.setItem('smartroom_power_limit', JSON.stringify(lim)); } catch {}
  },

  limparLimitePower: function() {
    this.setLimitePower('', undefined);
    this._limiteInfo = null;
    this._rerender();
  },

  // Lê o que está na tela antes de otimizar — cobre o caso de o usuário digitar o valor e
  // clicar direto no botão sem que o onchange tenha rodado.
  _sincronizarLimiteDoDOM: function() {
    const inputValor = document.getElementById('smartRoomLimiteValor');
    const inputUnidade = document.getElementById('smartRoomLimiteUnidade');
    if (!inputValor) return;

    // setLimitePower zera a marcação de "teto veio da liga X" por assumir edição manual —
    // mas aqui é só releitura da tela. Se os valores não mudaram, a marcação continua válida
    // (senão o rótulo da liga sumia do painel a cada Auto-Otimizar).
    const anterior = this._limiteLigaEscolhida;
    const lim = this._carregarLimite();
    const igual = String(lim.valor) === String(inputValor.value)
      && (!inputUnidade || lim.unidade === inputUnidade.value);

    this.setLimitePower(inputValor.value, inputUnidade ? inputUnidade.value : undefined);
    if (igual) this._limiteLigaEscolhida = anterior;
  },

  // Atalho "ficar na liga X" usando os power goals que o Farm Calculator já mantém.
  // O teto de uma liga NÃO é a meta dela — é a meta da liga SEGUINTE: quem quer continuar
  // em Diamond III precisa ficar abaixo do que promove pra Titan I. Por isso cada opção
  // aponta pra meta da próxima, com 0.001 a menos pra não parar exatamente em cima do
  // degrau (o otimizador chega a encostar no teto: nos testes parou em 500.000 EH/s cravado).
  _ligasComTeto: function() {
    if (typeof UI_FarmCalculator === 'undefined' || !UI_FarmCalculator.leagueData) return [];
    const ligas = Object.values(UI_FarmCalculator.leagueData);
    return ligas.map((liga, i) => {
      const proxima = ligas[i + 1];
      if (!proxima || !proxima.powerGoal) return null;
      const m = String(proxima.powerGoal).match(/([\d.]+)\s*(GH|TH|PH|EH|ZH|YH)\/s/i);
      if (!m) return null;
      const valor = Math.max(0, parseFloat(m[1]) - 0.001);
      return {
        nome: liga.name,
        proxima: proxima.name,
        metaProxima: proxima.powerGoal,
        valor: String(Number(valor.toFixed(3))),
        unidade: m[2].toUpperCase(),
      };
    }).filter(Boolean);
  },

  usarMetaDaLiga: function(nomeLiga) {
    const alvo = this._ligasComTeto().find(l => l.nome === nomeLiga);
    if (!alvo) return;
    this.setLimitePower(alvo.valor, alvo.unidade);
    this._limiteLigaEscolhida = nomeLiga;
    this._limiteInfo = null;
    this._rerender();
  },

  mostrar: function(user, containerId) {
    const div = document.getElementById(containerId || 'roomplanner');
    if (!div) return;

    const userData = user || State.getUserData();
    if (!userData || !userData.roomData || !userData.powerData) {
      div.innerHTML = '<p class="error">Dados de racks não disponíveis. Analise seu perfil primeiro.</p>';
      return;
    }

    const racks = userData.roomData.racks || [];
    if (racks.length === 0) {
      div.innerHTML = '<p class="warning">Nenhum rack encontrado.</p>';
      return;
    }

    div.innerHTML = this.render(userData);
    ChipTooltip.init();
    this._bindDragScroll();
    this._bindSalaSwipe();
    this._restaurarScrollSala();
  },

  // Sem animação — evita o "pulo" visual toda vez que o próprio SmartRoom
  // re-renderiza (ex: depois de mover uma miner ou rodar o Auto-Otimizar).
  _restaurarScrollSala: function() {
    const viewport = document.getElementById('roomPlannerSalasViewport');
    if (!viewport) return;
    viewport.style.scrollBehavior = 'auto';
    viewport.scrollLeft = (this._salaAtualIndex || 0) * viewport.clientWidth;
    viewport.style.scrollBehavior = '';
  },

  // Painel de cada sala rola na horizontal (arrasta com o mouse), igual ao banner do jogo.
  _bindDragScroll: function() {
    if (this._dragBound) return;
    this._dragBound = true;
    let el = null, startX = 0, scrollStart = 0, dragged = false;

    document.addEventListener('mousedown', e => {
      const target = e.target.closest('.room-planner-sala-scroll');
      if (!target) return;
      el = target;
      startX = e.clientX;
      scrollStart = target.scrollLeft;
      dragged = false;
    });

    document.addEventListener('mousemove', e => {
      if (!el) return;
      const dx = e.clientX - startX;
      if (Math.abs(dx) > 4) {
        dragged = true;
        el.classList.add('dragging');
      }
      el.scrollLeft = scrollStart - dx;
    });

    document.addEventListener('mouseup', () => {
      if (el) el.classList.remove('dragging');
      el = null;
    });

    // Depois de um arraste real, engole o próximo clique pra não selecionar/mover
    // miner sem querer enquanto o usuário só estava rolando a sala.
    document.addEventListener('click', e => {
      if (dragged) {
        e.stopPropagation();
        e.preventDefault();
        dragged = false;
      }
    }, true);
  },

  render: function(userData) {
    const racks = userData.roomData.racks || [];
    const invMiners = UI_Inventario.minersCached || [];
    const poolSize = userData.roomData.miners.length + invMiners.reduce((s, m) => s + (m.quantity || 1), 0);

    let html = '<div class="room-planner">';

    html += '<div class="room-planner-header">';
    html += '<div class="room-planner-title-row">';
    html += '<h3 class="room-planner-title">🏠 SmartRoom</h3>';
    html += '<div class="room-planner-power-badge">⚡ Poder atual: <strong>' + Utils.formatPower(userData.powerData.current_power * 1e9) + '</strong></div>';
    html += '</div>';
    html += '<div class="room-planner-actions">';
    html += '<button onclick="UI_RoomPlanner.executarAutoOtimizacao()" class="room-planner-auto-btn">⚡ Auto-Otimizar <span class="planner-pool-count">' + poolSize + ' miners disponíveis</span></button>';
    if (this.sim.ativo) html += '<button onclick="UI_RoomPlanner.resetarSimulacao()" class="room-planner-reset-btn" title="Descarta remoções/adições/trocas e volta pro estado real">🔄 Resetar simulação</button>';
    html += '</div>';
    html += this._renderLimiteControle();
    html += '</div>';

    html += '<div class="room-planner-tabs">';
    html += '<button onclick="UI_RoomPlanner.setPlannerMode(\'atual\')" class="room-planner-tab' + (this._plannerMode === 'atual' ? ' active' : '') + '">📍 Atual</button>';
    html += '<button onclick="UI_RoomPlanner.setPlannerMode(\'otimizado\')" class="room-planner-tab' + (this._plannerMode === 'otimizado' ? ' active' : '') + '">✨ Simulação</button>';
    html += '</div>';

    if (this._plannerMode === 'otimizado') {
      html += this._renderSalaOtimizada(userData);
    } else {
      html += this._renderSalaAtual(userData);
    }

    html += '</div>';
    return '<div id="roomPlannerContainer">' + html + '</div>';
  },

  _rerender: function() {
    const userData = State.getUserData();
    const container = document.getElementById('roomPlannerContainer');
    if (container) container.outerHTML = this.render(userData);
    this._restaurarScrollSala();
  },

  _renderLimiteControle: function() {
    const lim = this._carregarLimite();
    const limiteGH = this._limiteEmGH();

    let html = '<div class="room-planner-limite">';
    html += '<span class="room-planner-limite-label" title="Teto do poder que define a liga (o &quot;Maximum power&quot; do jogo: base + bônus de coleção, sets e racks, sem o poder temporário, que expira e não promove).">🎯 Limite de poder</span>';
    html += '<input type="number" id="smartRoomLimiteValor" class="room-planner-limite-input" min="0" step="any" placeholder="sem limite"'
      + ' value="' + (lim.valor === null || lim.valor === undefined ? '' : lim.valor) + '"'
      + ' onchange="UI_RoomPlanner.setLimitePower(this.value, undefined)">';
    html += '<select id="smartRoomLimiteUnidade" class="room-planner-limite-select" onchange="UI_RoomPlanner.setLimitePower(undefined, this.value)">';
    Object.keys(this._UNIDADES_POWER).forEach(u => {
      html += '<option value="' + u + '"' + (lim.unidade === u ? ' selected' : '') + '>' + u + '/s</option>';
    });
    html += '</select>';

    if (limiteGH) {
      html += '<button class="room-planner-limite-clear" onclick="UI_RoomPlanner.limparLimitePower()" title="Remover o limite">✕</button>';
    }

    const ligas = this._ligasComTeto();
    if (ligas.length) {
      html += '<select class="room-planner-limite-select room-planner-limite-liga" onchange="UI_RoomPlanner.usarMetaDaLiga(this.value); this.selectedIndex=0;">';
      html += '<option value="">🏆 quer ficar no topo de qual liga?</option>';
      ligas.forEach(l => {
        html += '<option value="' + l.nome + '">Topo de ' + l.nome + ' — até ' + l.valor + ' ' + l.unidade + '/s</option>';
      });
      html += '</select>';
    }

    if (limiteGH) {
      const escolhida = this._limiteLigaEscolhida ? ligas.find(l => l.nome === this._limiteLigaEscolhida) : null;
      html += '<span class="room-planner-limite-hint">O Auto-Otimizar não vai passar de ' + Utils.formatPower(limiteGH * 1e9) + '.'
        + (escolhida ? ' Você fica no <strong>topo de ' + escolhida.nome + '</strong>, logo abaixo dos ' + escolhida.metaProxima + ' que promovem pra ' + escolhida.proxima + '.' : '')
        + ' O teto é aplicado ao poder <strong>sem o temporário</strong>, que é o que decide a liga.'
        + '</span>';
    } else {
      html += '<span class="room-planner-limite-hint">Sem limite: o Auto-Otimizar usa o máximo de poder possível.</span>';
    }
    html += '</div>';

    html += this._renderModoControle();
    return html;
  },

  // Escolha entre extrair o máximo de poder e preservar a sala já montada.  São objetivos
  // opostos e os dois são legítimos, então não dá pra escolher um por baixo dos panos: quem
  // quer descobrir o teto da coleção precisa de 'maximo', quem só quer ajustar a liga sem
  // desmontar tudo precisa de 'preservar'.
  _renderModoControle: function() {
    const modo = this._carregarModo();
    const opcoes = [
      { id: 'maximo', rotulo: '🚀 Máximo poder', dica: 'Reorganiza a sala inteira em busca do maior poder possível, movendo até miners que já estão instaladas.  Gera mais trabalho pra executar no jogo.' },
      { id: 'trocar', rotulo: '🔁 Trocar as mais fracas', dica: 'Troca miners da sala por outras melhores do inventário, sem mudar as outras de lugar.  Rende mais que o Preservar, com bem menos trabalho que o Máximo poder.' },
      { id: 'preservar', rotulo: '📌 Preservar sala', dica: 'Miner já instalada não sai do lugar: o inventário só entra nas vagas livres.  Bem menos trabalho pra executar, mas não alcança o poder máximo.' },
    ];

    let html = '<div class="room-planner-modo">';
    html += '<span class="room-planner-modo-label">⚙️ Objetivo</span>';
    html += '<div class="room-planner-modo-botoes">';
    opcoes.forEach(o => {
      html += '<button class="room-planner-modo-btn' + (modo === o.id ? ' ativo' : '') + '"'
        + ' onclick="UI_RoomPlanner.setModoOtimizacao(\'' + o.id + '\')"'
        + ' title="' + o.dica.replace(/"/g, '&quot;') + '">' + o.rotulo + '</button>';
    });
    html += '</div>';
    html += '<span class="room-planner-modo-hint">' + (opcoes.find(o => o.id === modo) || opcoes[0]).dica + '</span>';
    html += '</div>';
    return html;
  },

  _agruparRacksPorSala: function(racks) {
    const salaMap = {};
    racks.forEach(rack => {
      const sala = (rack.placement?.room_level || 0) + 1;
      if (!salaMap[sala]) salaMap[sala] = [];
      salaMap[sala].push(rack);
    });
    Object.values(salaMap).forEach(arr => {
      arr.sort((a, b) => {
        const dy = (a.placement?.y || 0) - (b.placement?.y || 0);
        return dy !== 0 ? dy : (a.placement?.x || 0) - (b.placement?.x || 0);
      });
    });
    return salaMap;
  },

  // Cada sala tem seu próprio layout visual de linhas, confirmado com dados reais do jogo:
  // Sala 1 junta 2 níveis de "y" por linha (8 racks, depois 4). As demais salas seguem um
  // padrão fixo de 4 / 8 / 6 racks por linha, na ordem de y depois x.
  _agruparRacksPorLinha: function(racksDaSala, salaNumero) {
    const ordenados = [...racksDaSala].sort((a, b) => {
      const dy = (a.placement?.y || 0) - (b.placement?.y || 0);
      return dy !== 0 ? dy : (a.placement?.x || 0) - (b.placement?.x || 0);
    });

    if (parseInt(salaNumero) === 1) {
      const linhaMap = {};
      ordenados.forEach(rack => {
        const linha = Math.floor((rack.placement?.y || 0) / 2);
        if (!linhaMap[linha]) linhaMap[linha] = [];
        linhaMap[linha].push(rack);
      });
      return linhaMap;
    }

    const tamanhos = [4, 8, 6];
    const linhaMap = {};
    let i = 0, linha = 0;
    while (i < ordenados.length) {
      const tam = tamanhos[linha % tamanhos.length];
      linhaMap[linha] = ordenados.slice(i, i + tam);
      i += tam;
      linha++;
    }
    return linhaMap;
  },

  _renderSalaAtual: function(userData) {
    const racks = userData.roomData.racks || [];
    const allMiners = userData.roomData.miners || [];

    const impactPorIndex = {};
    const primeiraPorIndex = {};
    Calculations.calcularImpactos(userData).forEach(imp => {
      impactPorIndex[imp.minerIndex] = imp.impact;
      primeiraPorIndex[imp.minerIndex] = imp.isFirstOfType;
    });
    const allMinersIndexed = allMiners.map((m, i) => ({ ...m, _impact: impactPorIndex[i], _primeira: primeiraPorIndex[i] }));

    // Versão normalizada (mesmo shape usado no pool simulado) só pra calcular o impacto real
    // de cada rack (_poderBrutoRecalculado espera name/power/bonus_percent/_rackId).
    const poolNormalizado = allMiners.map(m => ({
      name: m.name,
      level: m.level_label || m.level,
      power: m.power,
      bonus_percent: m.bonus_percent || 0,
      _rackId: m.placement?.user_rack_id,
    }));

    const salaMap = this._agruparRacksPorSala(racks);
    return this._renderSalasCarousel(salaMap, (sala, salaNumero) => {
      let html = '';
      const numeroPorRackId = {};
      sala.forEach((r, i) => numeroPorRackId[r._id] = i + 1);
      const linhaMap = this._agruparRacksPorLinha(sala, salaNumero);
      Object.keys(linhaMap).sort((a, b) => parseInt(a) - parseInt(b)).forEach(y => {
        html += '<div class="room-planner-racks">';
        linhaMap[y].forEach(rack => {
          const miners = allMinersIndexed.filter(m => m.placement?.user_rack_id === rack._id);
          html += this._renderRackCard(rack, miners, false, numeroPorRackId[rack._id], poolNormalizado, racks);
        });
        html += '</div>';
      });
      return html;
    });
  },

  _renderSalaOtimizada: function(userData) {
    const racks = userData.roomData.racks || [];
    this.sim.garantirInicializado(userData);
    if (this.sim.poderEstimado == null) this.sim.recalcular(userData);
    const result = this.sim;
    const poderAtual = userData.powerData.current_power;
    const ganho = result.poderEstimado - poderAtual;
    const ganhoColor = ganho >= 0 ? '#4caf50' : '#f44336';
    // formatPower descarta o sinal (usa Math.abs), então uma perda saía como se fosse
    // ganho — "19.168 Eh/s (-2.86%)". formatPowerSigned prefixa + ou - corretamente.
    const ganhoStr = Utils.formatPowerSigned(ganho * 1e9);
    const ganhoPercent = ((ganho / poderAtual) * 100).toFixed(2);

    const bonusAtualPercent = (userData.powerData.bonus_percent || 0) / 100;
    const bonusAtualValor = userData.powerData.bonus || 0;
    const bonusEstimado = this._calcularBonusEstimado(Object.values(result.rackAssignments).flat(), racks, userData);
    const bonusDeltaPercent = bonusEstimado.percentual - bonusAtualPercent;
    const bonusDeltaColor = bonusDeltaPercent >= 0 ? '#4caf50' : '#f44336';

    let html = '<div class="room-planner-comparison">';
    html += '<div class="comparison-item"><span class="comparison-label">Atual</span><span class="comparison-value">' + Utils.formatPower(poderAtual * 1e9) + '</span></div>';
    html += '<div class="comparison-arrow">→</div>';
    html += '<div class="comparison-item"><span class="comparison-label">Estimado</span><span class="comparison-value">' + Utils.formatPower(result.poderEstimado * 1e9) + '</span></div>';
    html += '<div class="comparison-delta" style="color:' + ganhoColor + '">' + ganhoStr + ' (' + (ganho >= 0 ? '+' : '') + ganhoPercent + '%)</div>';
    html += '</div>';
    html += '<div class="room-planner-comparison room-planner-comparison-bonus">';
    html += '<div class="comparison-item"><span class="comparison-label">Bônus atual</span><span class="comparison-value">+' + bonusAtualPercent.toFixed(2) + '% <small>(' + Utils.formatPower(bonusAtualValor * 1e9) + ')</small></span></div>';
    html += '<div class="comparison-arrow">→</div>';
    html += '<div class="comparison-item"><span class="comparison-label">Bônus estimado</span><span class="comparison-value">+' + bonusEstimado.percentual.toFixed(2) + '% <small>(' + Utils.formatPower(bonusEstimado.valor * 1e9) + ')</small></span></div>';
    html += '<div class="comparison-delta" style="color:' + bonusDeltaColor + '">' + (bonusDeltaPercent >= 0 ? '+' : '') + bonusDeltaPercent.toFixed(2) + '%</div>';
    html += '</div>';

    // Terceira linha: o poder que a liga enxerga. Só aparece quando há temporário ativo,
    // porque sem ele esta linha seria idêntica à de cima. Desconta o poder temporário do
    // total — NÃO usa o max_power da API, que é marca d'água do maior poder já registrado
    // e não acompanha quando a sala perde poder (ver Utils.poderSemTemporario).
    const descontoLiga = userData.powerData.current_power
      ? userData.powerData.current_power - Utils.poderSemTemporario(userData.powerData)
      : 0;
    if (Utils.poderTemporario(userData.powerData) > 0 && descontoLiga > 0) {
      const ligaAtual = Utils.poderSemTemporario(userData.powerData);
      const ligaEstimada = result.poderEstimado - descontoLiga;
      const ligaGanho = ligaEstimada - ligaAtual;
      const ligaColor = ligaGanho >= 0 ? '#4caf50' : '#f44336';
      html += '<div class="room-planner-comparison room-planner-comparison-liga">';
      html += '<div class="comparison-item"><span class="comparison-label">Sem temporário</span><span class="comparison-value">' + Utils.formatPower(ligaAtual * 1e9) + '</span></div>';
      html += '<div class="comparison-arrow">→</div>';
      html += '<div class="comparison-item"><span class="comparison-label">Estimado sem temporário</span><span class="comparison-value">~' + Utils.formatPower(ligaEstimada * 1e9) + '</span></div>';
      html += '<div class="comparison-delta" style="color:' + ligaColor + '">' + Utils.formatPowerSigned(ligaGanho * 1e9) + '</div>';
      html += '<div class="comparison-liga-nota">🏆 é este o poder que você sustenta e que importa pra liga.  Os ' + Utils.formatPower(Utils.poderTemporario(userData.powerData) * 1e9) + ' de poder temporário (boost, Freon e expedição do hamster) entram no total acima, mas expiram e não promovem.</div>';
      html += '</div>';
    }

    html += this._renderLimiteStatus(result.poderEstimado);
    html += '<p class="planner-pool-info">' + result.totalPlaced + ' miners alocadas de ' + result.totalPool + ' disponíveis</p>';
    html += '<p class="planner-edit-hint">✏️ Clique numa miner e depois em outra célula pra trocar, ou pegue uma miner do banco abaixo e clique num rack pra encaixar.</p>';

    this._anexarImpactosPool(Object.values(result.rackAssignments).flat(), racks, userData);

    const salaMap = this._agruparRacksPorSala(racks);
    html += this._renderSalasCarousel(salaMap, (sala, salaNumero) => {
      let inner = '';
      const numeroPorRackId = {};
      sala.forEach((r, i) => numeroPorRackId[r._id] = i + 1);
      const linhaMap = this._agruparRacksPorLinha(sala, salaNumero);
      Object.keys(linhaMap).sort((a, b) => parseInt(a) - parseInt(b)).forEach(y => {
        inner += '<div class="room-planner-racks">';
        linhaMap[y].forEach(rack => {
          const miners = result.rackAssignments[rack._id] || [];
          inner += this._renderRackCard(rack, miners, true, numeroPorRackId[rack._id], Object.values(result.rackAssignments).flat(), racks);
        });
        inner += '</div>';
      });
      return inner;
    });

    html += this._renderBanco();
    html += this._renderListaDeAcoes(userData);
    return html;
  },

  // Fica logo abaixo da comparação de poder pra deixar claro o quanto sobrou de folga até o
  // teto — e, quando o plano estoura mesmo assim, explicar por quê (edição manual depois do
  // Auto-Otimizar, ou poder fixo de games/temp maior que o próprio limite).
  _renderLimiteStatus: function(poderEstimado) {
    const limiteGH = this._limiteEmGH();
    if (!limiteGH) return '';

    // O teto vale pro poder que decide a liga, então a comparação também tem que ser feita
    // nele — comparar o total contra o teto acusaria "estourou" num plano correto sempre
    // que houvesse boost temporário ativo.
    const desconto = this._descontoDeLiga();
    const poderSemTempEstimado = poderEstimado - desconto;

    const dentro = poderSemTempEstimado <= limiteGH;
    const folga = limiteGH - poderSemTempEstimado;
    const info = this._limiteInfo;

    // A estimativa é ancorada no current_power da API (ver _calcularPoderEstimado): se esse
    // dado estiver defasado em relação às miners da sala, o número pode sair negativo e a
    // porcentagem viraria lixo ("-20000000%") — nesse caso mostra só o estado, sem o %.
    const percentualConfiavel = poderSemTempEstimado > 0;
    const uso = (poderSemTempEstimado / limiteGH) * 100;

    let html = '<div class="room-planner-limite-status ' + (dentro ? 'dentro' : 'estourado') + '">';
    html += '<span class="room-planner-limite-status-main">' + (dentro ? '🎯' : '⚠️') + ' Limite ' + Utils.formatPower(limiteGH * 1e9)
      + (percentualConfiavel ? ' — usando <strong>' + uso.toFixed(1) + '%</strong>' : '')
      + '</span>';
    if (percentualConfiavel) {
      html += '<span class="room-planner-limite-status-sub">'
        + (dentro ? 'folga de ' + Utils.formatPower(folga * 1e9) : 'passou ' + Utils.formatPower(-folga * 1e9) + ' do teto')
        + '</span>';
    }

    // Explica os racks que ficaram com buraco.  Vendo só o resultado, um rack meio vazio
    // parece erro do otimizador ou culpa do bônus baixo daquele rack, quando na verdade é o
    // teto segurando: sobrou espaço físico, mas não sobrou orçamento de poder.
    // Conta só quem passa da folga pelo poder BRUTO: é um limite inferior honesto e barato.
    // O número real de bloqueadas é maior, porque cada miner ainda soma bônus de coleção por
    // cima, mas medir isso exigiria recalcular a sala inteira uma vez por miner do banco.
    if (dentro && percentualConfiavel && folga >= 0 && this.sim && this.sim.banco && this.sim.banco.length) {
      const naoCabem = this.sim.banco.filter(m => (m.power || 0) > folga).length;
      if (naoCabem > 0) {
        const total = this.sim.banco.length;
        html += '<span class="room-planner-limite-status-sub">Rack com espaço sobrando é o teto agindo, não erro: '
          + 'restam só ' + Utils.formatPower(folga * 1e9) + ' de folga, e '
          + (naoCabem === total ? 'todas as ' + total : naoCabem + ' das ' + total)
          + ' miners no banco já passam disso sozinhas.</span>';
      }
    }

    if (desconto > 0) {
      html += '<span class="room-planner-limite-status-sub">O teto é aplicado ao poder <strong>sem o temporário</strong> — os '
        + Utils.formatPower(desconto * 1e9) + ' temporários não promovem, então não faz sentido cortar miner por causa deles.</span>';
    }

    // Isto é uma ESTIMATIVA local (ver _calcularPoderEstimado — âncora no current_power da
    // última análise + delta calculado aqui, não o valor que o RollerCoin vai computar de
    // verdade). Perto do teto essa margem de erro importa: instalar tudo de uma vez com base
    // só na simulação pode passar da liga sem avisar. Só aparece quando o uso já está alto
    // (>=90%) — com folga grande, o erro de estimativa não muda decisão nenhuma.
    if (percentualConfiavel && uso >= 90) {
      html += '<div class="room-planner-limite-aviso">⚠️ <strong>Perto do teto — instale devagar.</strong> '
        + 'Isto é uma estimativa; o poder real só fica certo quando o RollerCoin recalcula depois de cada instalação. '
        + 'Instale (ou remova) <strong>uma miner por vez</strong>, espere o jogo atualizar o poder oficial e reanalise aqui antes de continuar — '
        + 'instalar tudo de uma vez perto do limite pode te fazer passar de liga sem perceber.</div>';
    }

    if (info && info.inalcancavel) {
      html += '<span class="room-planner-limite-status-sub">O limite é menor que o poder fixo da conta (games), então não dá pra respeitar só tirando miners.</span>';
    } else if (info && info.removidas > 0) {
      html += '<span class="room-planner-limite-status-sub">' + info.removidas + ' miner(s) ficaram no banco pra caber no limite.</span>';
    }

    // O poder de liga aparece na linha de comparação "Sem temporário → Estimado sem temporário"
    // (ver _renderSalaOtimizada), junto dos demais números de poder.
    html += '</div>';
    return html;
  },

  // Carrossel horizontal entre salas (Sala 1, Sala 2...), igual ao jogo:
  // arrasta o título ou clica nas setas/pontos pra trocar de sala. Cada sala,
  // por sua vez, tem rolagem horizontal própria pras fileiras de racks
  // (ver _renderRackCard/room-planner-sala-scroll), então são dois níveis de
  // scroll horizontal independentes: um pra trocar de sala, outro pras fileiras.
  _renderSalasCarousel: function(salaMap, renderCorpoDaSala) {
    const keys = Object.keys(salaMap).sort((a, b) => parseInt(a) - parseInt(b));
    this._salaCount = keys.length;
    if (this._salaAtualIndex == null || this._salaAtualIndex >= keys.length) this._salaAtualIndex = 0;

    let html = '<div class="room-planner-nav">';
    html += '<button class="room-planner-nav-btn" onclick="UI_RoomPlanner._irParaSala(-1)">‹</button>';
    html += '<div class="room-planner-dots">';
    keys.forEach((sala, i) => {
      html += '<span class="room-planner-dot' + (i === this._salaAtualIndex ? ' active' : '') + '" onclick="UI_RoomPlanner._irParaSalaIndex(' + i + ')">Sala ' + sala + '</span>';
    });
    html += '</div>';
    html += '<button class="room-planner-nav-btn" onclick="UI_RoomPlanner._irParaSala(1)">›</button>';
    html += '</div>';

    html += '<div class="room-planner-salas" id="roomPlannerSalasViewport">';
    keys.forEach(sala => {
      html += '<div class="room-planner-sala">';
      html += '<div class="room-planner-sala-title">Sala ' + sala + '</div>';
      html += '<div class="room-planner-sala-scroll"><div class="room-planner-sala-track">';
      html += renderCorpoDaSala(salaMap[sala], sala);
      html += '</div></div>';
      html += '</div>';
    });
    html += '</div>';
    return html;
  },

  _irParaSala: function(delta) {
    const max = (this._salaCount || 1) - 1;
    this._salaAtualIndex = Math.min(max, Math.max(0, (this._salaAtualIndex || 0) + delta));
    this._scrollParaSalaAtual();
  },

  _irParaSalaIndex: function(i) {
    this._salaAtualIndex = i;
    this._scrollParaSalaAtual();
  },

  _scrollParaSalaAtual: function() {
    const viewport = document.getElementById('roomPlannerSalasViewport');
    if (!viewport) return;
    viewport.scrollTo({ left: this._salaAtualIndex * viewport.clientWidth, behavior: 'smooth' });
    document.querySelectorAll('.room-planner-dot').forEach((d, idx) => d.classList.toggle('active', idx === this._salaAtualIndex));
  },

  // Arrastar o título da sala troca de sala (swipe); arrastar dentro dos racks
  // continua rolando as fileiras (ver _bindDragScroll) — dois gestos separados
  // pra não conflitar um com o outro.
  _bindSalaSwipe: function() {
    if (this._swipeBound) return;
    this._swipeBound = true;
    let startX = null;

    document.addEventListener('mousedown', e => {
      if (e.target.closest('.room-planner-sala-title')) startX = e.clientX;
    });
    document.addEventListener('mouseup', e => {
      if (startX === null) return;
      const dx = e.clientX - startX;
      startX = null;
      if (Math.abs(dx) < 40) return;
      this._irParaSala(dx < 0 ? 1 : -1);
    });
  },

  _cellsOf: function(m) {
    return m.width || m.cells || 2;
  },

  // poolCompleto/racksTodos (opcionais): quando passados, calcula o IMPACTO REAL do rack —
  // quanto o poder total simulado cai se todas as miners desse rack saíssem de vez — em vez
  // de só "base × (1+bônus%)" isolado. Reaproveita a mesma _poderBrutoRecalculado usada em
  // todo o resto do otimizador, que já soma bônus de coleção + bônus de rack + bônus de SET
  // (ver _calcularBonusDeSetsNoPool) — então se esse rack tiver a última peça de um set
  // instalada, o impacto real mostrado já desconta a faixa de bônus do set que se perderia.
  _renderRackCard: function(rack, miners, editable, numero, poolCompleto, racksTodos) {
    const bonusPercent = (rack.bonus || 0) / 100;
    const width = rack.rack_info?.width || 2;
    const height = rack.rack_info?.height || 3;
    const capacidade = width * height;
    const celulasUsadas = miners.reduce((s, m) => s + (m.width || m.cells || 2), 0);
    const livres = capacidade - celulasUsadas;

    const poderBaseRack = miners.reduce((s, m) => s + m.power, 0);
    const poderComBonusRack = poderBaseRack * (1 + bonusPercent / 100);
    const extraRack = 'Base: ' + Utils.formatPower(poderBaseRack * 1e9) + " <span style='opacity:.6;'>(sem bônus)</span>";

    let impactoAttr = '';
    if (poolCompleto && racksTodos && miners.length) {
      const poderComRack = this._poderBrutoRecalculado(poolCompleto, racksTodos);
      const poderSemRack = this._poderBrutoRecalculado(poolCompleto.filter(m => m._rackId !== rack._id), racksTodos);
      const impactoRack = poderComRack - poderSemRack;
      impactoAttr = ' data-tip-impact="' + (impactoRack >= 0 ? '+' : '') + Utils.formatPower(impactoRack * 1e9) + '"';
    }

    let html = '<div class="room-planner-rack">';
    if (numero) html += '<div class="room-planner-rack-numero" title="' + rack.name + '">R' + numero + '</div>';
    html += '<div class="room-planner-rack-header"'
      + ' data-tip-status="' + rack.name + '"'
      + ' data-tip-power="' + Utils.formatPower(poderComBonusRack * 1e9) + '"'
      + ' data-tip-bonus="' + bonusPercent.toFixed(2) + '%"'
      + impactoAttr
      + ' data-tip-extra="' + extraRack + '">';
    html += '<span class="rack-bonus' + (bonusPercent > 0 ? ' bonus-positive' : '') + '">' + (bonusPercent > 0 ? '+' : '') + bonusPercent.toFixed(2) + '%</span>';
    // Rack com espaço sobrando durante a simulação levanta a pergunta óbvia "por que não
    // encheu?".  Quase sempre a resposta é o teto de poder, não falta de miner nem o bônus
    // do rack: a sala já bateu no limite e qualquer peça a mais passaria dele.  Sem dizer
    // isso, o buraco parece erro do otimizador.
    const motivoBuraco = (livres > 0 && this._plannerMode === 'otimizado' && this._limiteEmGH())
      ? ' <span class="rack-slots-motivo" title="A sala já atingiu o teto de poder configurado.  Encaixar mais qualquer miner aqui passaria do limite, então o espaço fica livre de propósito.  Não é o bônus deste rack nem falta de miners no banco.">🎯 teto</span>'
      : '';
    html += '<span class="rack-slots">' + (livres > 0 ? livres + ' livre' + (livres > 1 ? 's' : '') : 'cheio') + motivoBuraco + '</span>';
    html += '</div>';

    html += '<div class="room-planner-grid" style="--rack-w:' + width + ';">';

    // Sempre ordena pela posição física original (y depois x) — inclusive na Simulação, senão
    // as miners aparecem na ordem "de array" (que não bate com a posição real) e parecem ter
    // trocado de lugar sozinhas mesmo sem nenhuma edição de verdade. Miners sem posição
    // conhecida (recém adicionadas/movidas pelo otimizador) vão pro fim da lista (Infinity),
    // sem empurrar as que já tinham lugar certo.
    //
    // CRÍTICO: ordena os ÍNDICES originais, não os objetos — se ordenássemos uma cópia dos
    // objetos, a posição na lista ordenada (idx) deixaria de bater com a posição real no
    // array `miners`, e o clique de remover/mover (que usa esse idx como data-slot-index)
    // acabava agindo sobre OUTRA miner (bug real: clicar em "remover Spade Note" removia a
    // Diamond Note ou a Club Note, que estavam em outra posição do array).
    const ordemExibicao = miners.map((_, i) => i).sort((ia, ib) => {
      const a = miners[ia], b = miners[ib];
      const ay = a.placement?.y ?? a._placementY ?? Infinity;
      const by = b.placement?.y ?? b._placementY ?? Infinity;
      if (ay !== by) return ay - by;
      const ax = a.placement?.x ?? a._placementX ?? Infinity;
      const bx = b.placement?.x ?? b._placementX ?? Infinity;
      if (ax !== bx) return ax - bx;
      return ia - ib;
    });

    ordemExibicao.forEach(idx => {
      const m = miners[idx];
      const level = m.level_label || m.level || '';
      const w = Math.min(m.width || m.cells || 2, width);
      const bonus = ((m.bonus_percent ?? (m.bonus != null ? m.bonus * 100 : 0)) / 100);
      const rc = this._getRarityClass(level);
      const img = this._getMinerImage(m.name);
      const podeEditar = editable && !m._fixo;
      const isSelected = podeEditar && this._selectedSlot && this._selectedSlot.type === 'rack' && String(this._selectedSlot.rackId) === String(rack._id) && this._selectedSlot.index === idx;
      const editAttrs = podeEditar ? ' onclick="UI_RoomPlanner.onRackCellClick(this)" data-rack-id="' + rack._id + '" data-slot-index="' + idx + '"' : '';
      const impactoAttr = m._impact != null ? ' data-tip-impact="' + (m._impact >= 0 ? '+' : '') + Utils.formatPower(m._impact * 1e9) + '"' : '';
      const primeiraTxt = m._primeira === true ? ' — 🥇 1ª do tipo (dá bônus de coleção)' : m._primeira === false ? ' — 🔁 duplicata (sem bônus de coleção extra)' : '';
      const statusTip = (m._fixo ? m.name + ' (' + level + ') — parte de um set, fixa' : m.name + ' (' + level + ')') + primeiraTxt;
      html += '<div class="rack-cell miner-cell ' + rc + (isSelected ? ' miner-cell-selected' : '') + (podeEditar ? ' editable' : '') + (m._fixo ? ' miner-cell-fixo' : '') + '" style="grid-column:span ' + w + '"'
        + editAttrs
        + ' data-tip-status="' + statusTip + '"'
        + ' data-tip-power="' + Utils.formatPower(m.power * 1e9) + '"'
        + ' data-tip-bonus="' + bonus.toFixed(2) + '%"'
        + impactoAttr + '>';
      if (podeEditar) html += '<span class="rack-cell-remove" onclick="event.stopPropagation();UI_RoomPlanner.onRemoverDoRack(\'' + rack._id + '\',' + idx + ')" title="Devolver ao banco">✕</span>';
      if (m._fixo) html += '<span class="rack-cell-lock" title="Parte de um set, não é movida pelo otimizador">🔒</span>';
      if (m._primeira === true) html += '<span class="rack-cell-primeira" title="1ª do tipo — dá bônus de coleção">🥇</span>';
      else if (m._primeira === false) html += '<span class="rack-cell-duplicata" title="Duplicata — não dá bônus de coleção extra">🔁</span>';
      html += img
        ? '<img class="rack-miner-img" src="' + img + '" alt="' + m.name + '">'
        : '<span class="cell-name">' + m.name + '</span>';
      html += '</div>';
    });
    for (let i = 0; i < livres; i++) {
      const editAttrs = editable ? ' onclick="UI_RoomPlanner.onRackCellClick(this)" data-rack-id="' + rack._id + '" data-empty="1"' : '';
      html += '<div class="rack-cell empty-cell' + (editable ? ' editable' : '') + '"' + editAttrs + '></div>';
    }

    html += '</div></div>';
    return html;
  },

  _getMinerImage: function(name) {
    if (typeof MINERS_DATABASE === 'undefined') return '';
    const d = MINERS_DATABASE.find(d => d.name.toLowerCase() === name.toLowerCase() && d.imageUrl);
    return d ? d.imageUrl : '';
  },

  _getRarityClass: function(level) {
    const map = { Common: 'rarity-common', Uncommon: 'rarity-uncommon', Rare: 'rarity-rare', Epic: 'rarity-epic', Legendary: 'rarity-legendary', Unreal: 'rarity-unreal' };
    return map[level] || 'rarity-common';
  },

  // Recalcula poder base + bônus de coleção + bônus de rack pra um pool qualquer,
  // usando SEMPRE a mesma fórmula (aproximada) dos dois lados de uma comparação —
  // isso cancela qualquer viés sistemático da fórmula (ver _calcularPoderEstimado).
  _poderBrutoRecalculado: function(pool, racks) {
    const base = pool.reduce((s, m) => s + m.power, 0);
    const seen = new Set();
    let bonusSum = 0;
    pool.forEach(m => {
      const key = m.name.toLowerCase() + '|' + (m.level || m.level_label || '').toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        bonusSum += (m.bonus_percent || 0);
      }
    });
    const colecaoBonus = base * (bonusSum / 10000);
    const rackFactorMap = {};
    racks.forEach(r => rackFactorMap[r._id] = (r.bonus || 0) / 10000);
    const rackBonus = pool.reduce((s, m) => s + m.power * (rackFactorMap[m._rackId] || 0), 0);
    const bonusDeSets = this._calcularBonusDeSetsNoPool(pool, base, racks);
    return base + colecaoBonus + rackBonus + bonusDeSets.percent + bonusDeSets.flat;
  },

  // Uma peça de SetsData "bate" com uma miner real por nome + poder (mesma tolerância usada
  // em UI_Inventario.getTotalMinerCount) — não dá pra confiar em nível/label porque o
  // SetsData usa level numérico (0,1,2...) e a API usa level_label ("Common", "Legendary"...),
  // formatos incompatíveis. Poder é bem mais específico por tier e evita esse problema.
  _matchSetPiece: function(setMiner, minerLike) {
    if (!minerLike || !minerLike.name) return false;
    if (setMiner.title.toLowerCase() !== minerLike.name.toLowerCase()) return false;
    const tolerancia = Math.max(0.001, setMiner.power * 0.01);
    return Math.abs((minerLike.power || 0) - setMiner.power) < tolerancia;
  },

  // Acha, dentre os racks instalados, quais são do TIPO temático de um set (por nome — ex:
  // "Royal Rack 8" pro Royal Set). Pode haver mais de um rack do mesmo tipo. Retorna null se
  // o set não tem rack próprio nos dados (não deveria acontecer, mas por garantia).
  _racksDoSet: function(set, racksInstalados) {
    if (!set.rack || !set.rack.title) return null;
    const ids = new Set();
    (racksInstalados || []).forEach(r => {
      if (r.name && r.name.toLowerCase() === set.rack.title.toLowerCase()) ids.add(r._id);
    });
    return ids;
  },

  // Cada rack físico do tipo do set dá o bônus da faixa máxima DE FORMA INDEPENDENTE —
  // dois "Radio Rack 8" completos valem 2x o bônus, não 1x (confirmado: usuário tem 2
  // "The Lost Treasure Rack 8" completos e ganha +80% de CADA um, não um só +80%
  // compartilhado). _racksDoSet junta todos os racks do tipo num Set só, o que é certo
  // pra perguntas tipo "essa peça está em ALGUM rack do set?", mas errado pra montar o
  // Auto-Otimizar: usado do jeito errado, ele deixava uma peça duplicada (ex: 2ª Drama
  // Chest do inventário) entrar no MESMO rack que já tinha uma, expulsando uma peça
  // realmente diferente que faltava — e derrubando a faixa de +80% pra 0% por uma troca
  // que não trazia ganho nenhum. Esta função devolve os racks como instâncias
  // SEPARADAS, pra cada uma ser tratada (proteção, empurrão de valor, alocação) como o
  // "seu próprio set" que é.
  _instanciasDoSet: function(set, racksInstalados) {
    if (!set.rack || !set.rack.title) return [];
    return (racksInstalados || [])
      .filter(r => r.name && r.name.toLowerCase() === set.rack.title.toLowerCase())
      .map(r => r._id);
  },

  // Status de UM set dado um conjunto de miners "instaladas" (ou candidatas a instalar):
  // quantas peças distintas do set batem, e quanto bônus as faixas alcançadas dão.
  //
  // Regra medida no jogo em 2026-12-09 (substitui a de julho, que tratava o set como
  // tudo-ou-nada pela faixa máxima): TODAS as faixas alcançadas contam e SE SOMAM.
  // Royal Set (faixas +25% com 2 e +45% com 4): 2 peças deram +25, 3 peças +25 e 4 peças +70.
  // The Lost Treasure (+20% com 2, +50% com 3, +80% com 4): tirar a 3ª peça derrubou 50
  // pontos de set (70 para 20), e não 30, como seria se só a faixa mais alta contasse.
  //
  // O bônus de set só conta miners instaladas ESPECIFICAMENTE no rack temático do próprio set
  // (ex: as miners do Royal Set só contam se estiverem dentro do rack "Royal Rack 8" — em
  // qualquer outro rack, mesmo instaladas na sala, não valem nada pro set). Por isso, quando
  // `racksDoSet` é passado, filtra `minersInstaladas` pelo `_rackId` antes de contar — passe
  // `null`/omita quando quiser ignorar essa exigência (ex: pra saber se o usuário "possui" a
  // peça em algum lugar, sala ou inventário, sem se importar onde).
  _statusDoSet: function(set, minersInstaladas, racksDoSet) {
    const elegiveis = racksDoSet ? minersInstaladas.filter(m => racksDoSet.has(m._rackId)) : minersInstaladas;
    const pecasInstaladas = set.miners.filter(sm => elegiveis.some(m => this._matchSetPiece(sm, m)));
    const qtd = pecasInstaladas.length;
    // Faixas alcançadas SOMAM (ver comentário acima): tierAtivo é um objeto sintético com a
    // soma de todas elas, no mesmo formato de um nível do SetsData, e `faixaMaisAlta` é o
    // nível real mais alto alcançado (usado pra marcar "você está aqui").
    const alcancadas = set.levels.filter(lvl => qtd >= lvl.condition_amount);
    const faixaMaisAlta = alcancadas.reduce((max, lvl) => (!max || lvl.condition_amount > max.condition_amount) ? lvl : max, null);
    const tierAtivo = faixaMaisAlta ? {
      condition_amount: faixaMaisAlta.condition_amount,
      percent_power: alcancadas.reduce((s, lvl) => s + (lvl.percent_power || 0), 0),
      bonus_power: alcancadas.reduce((s, lvl) => s + (lvl.bonus_power || 0), 0),
    } : null;
    return { set, qtd, tierAtivo, faixaMaisAlta, protegidoMinimo: tierAtivo ? tierAtivo.condition_amount : 0, pecasInstaladas };
  },

  // Bônus de TODOS os sets aplicável a um pool (instalado real ou simulado) — cada set ativo
  // contribui ou um % sobre o poder base (percent_power, mesma mecânica do bônus de coleção
  // normal) ou um valor fixo em Gh/s (bonus_power) — nunca os dois na mesma faixa. Precisa de
  // `racks` (os racks reais da sala) pra achar qual(is) é o rack temático de cada set.
  _calcularBonusDeSetsNoPool: function(pool, baseTotal, racks) {
    let percent = 0, flat = 0;
    if (typeof SetsData === 'undefined') return { percent, flat };
    const fr = this._fracaoDeSetsNoPool(pool, racks);
    return { percent: baseTotal * fr.pct, flat: fr.flat };
  },

  // Bônus de sets de um pool como FRAÇÃO da base (pct, ex: 0.70 = +70%) mais o fixo (flat),
  // somando cada rack físico do set separadamente (ver _instanciasDoSet).  Usado pelo Impacto
  // e pelo Ganho, que precisam do bônus de set antes e depois de uma única miner mudar.
  _fracaoDeSetsNoPool: function(pool, racks) {
    let pct = 0, flat = 0;
    if (typeof SetsData === 'undefined') return { pct, flat };
    SetsData.sets.forEach(set => {
      this._instanciasDoSet(set, racks || []).forEach(rackId => {
        const status = this._statusDoSet(set, pool, new Set([rackId]));
        if (!status.tierAtivo) return;
        pct += (status.tierAtivo.percent_power || 0) / 10000;
        flat += status.tierAtivo.bonus_power || 0;
      });
    });
    return { pct, flat };
  },

  // Quanto poder REAL cada faixa de um set vale hoje, e quanto se perde caindo pra cada
  // faixa mais baixa (ou saindo do set inteiro) — a base de referência é o poder base
  // instalado agora, então os valores em Gh/s são reais, não uma % abstrata.
  _progressoDeSets: function(userData) {
    if (typeof SetsData === 'undefined') return [];
    const racks = userData.roomData.racks || [];
    const roomMiners = userData.roomData.miners || [];
    const invMiners = (typeof UI_Inventario !== 'undefined' && UI_Inventario.minersCached) || [];

    const instaladas = roomMiners.map(m => ({ name: m.name, power: m.power, _rackId: m.placement?.user_rack_id }));
    const noInventario = [];
    invMiners.forEach(m => {
      for (let i = 0; i < (m.quantity || 1); i++) noInventario.push({ name: m.name, power: m.power });
    });

    const baseAtual = roomMiners.reduce((s, m) => s + m.power, 0);
    const valorDaFaixa = lvl => !lvl ? 0 : (lvl.percent_power ? baseAtual * (lvl.percent_power / 10000) : lvl.bonus_power);

    return SetsData.sets.map(set => {
      const racksDoSet = this._racksDoSet(set, racks);
      const temRackDoSet = !!(racksDoSet && racksDoSet.size);

      const statusInstalado = this._statusDoSet(set, instaladas, racksDoSet);
      // "posse total" ignora rack de propósito — é só pra saber se existe alguma unidade a
      // mais (na sala, fora do rack certo, ou no inventário) que poderia ser movida/instalada
      // pra contar de verdade.
      const statusPosseTotal = this._statusDoSet(set, instaladas.concat(noInventario), null);
      if (statusPosseTotal.qtd === 0) return null;

      const niveisOrdenados = [...set.levels].sort((a, b) => a.condition_amount - b.condition_amount);
      const valorAtual = valorDaFaixa(statusInstalado.tierAtivo);

      // valor de cada faixa = ACUMULADO até ela (as faixas se somam, ver _statusDoSet)
      let acumulado = 0;
      const faixas = niveisOrdenados.map(lvl => ({
        condition_amount: lvl.condition_amount,
        valor: (acumulado += valorDaFaixa(lvl)),
        ativa: statusInstalado.faixaMaisAlta === lvl,
        alcancada: statusInstalado.qtd >= lvl.condition_amount,
      }));

      const proximaFaixa = niveisOrdenados.find(lvl => lvl.condition_amount > statusInstalado.qtd);

      return {
        set,
        rackTitle: set.rack ? set.rack.title : null,
        temRackDoSet,
        qtdInstalada: statusInstalado.qtd,
        totalPecas: set.miners.length,
        temExtraForaDoRackOuInventario: statusPosseTotal.qtd > statusInstalado.qtd,
        valorAtual,
        faixas,
        proximaFaixa: proximaFaixa ? {
          faltam: proximaFaixa.condition_amount - statusInstalado.qtd,
          ganho: valorDaFaixa(proximaFaixa),
        } : null,
      };
    }).filter(Boolean);
  },

  _renderProgressoSets: function(userData) {
    const progresso = this._progressoDeSets(userData);
    if (!progresso.length) return '';

    let html = '<div class="sets-progresso">';
    html += '<h3 class="sets-progresso-title">🎁 Progresso dos Sets</h3>';

    progresso.forEach(p => {
      html += '<div class="sets-progresso-card">';
      html += '<div class="sets-progresso-header">';
      html += '<strong>' + p.set.title + '</strong>';
      html += '<span class="sets-progresso-count">' + p.qtdInstalada + '/' + p.totalPecas + ' peças no rack "' + p.rackTitle + '"' + (p.temExtraForaDoRackOuInventario ? ' (+ peças fora dele/no inventário)' : '') + '</span>';
      html += '</div>';
      if (!p.temRackDoSet) {
        html += '<div class="sets-faixa-perda" style="margin-bottom:8px;">⚠️ Você ainda não tem o rack "' + p.rackTitle + '" instalado — sem ele, nenhuma peça conta pro bônus deste set, mesmo que estejam instaladas em outros racks.</div>';
      }

      html += '<div class="sets-progresso-faixas">';
      p.faixas.forEach(f => {
        const perda = p.valorAtual - f.valor;
        html += '<div class="sets-faixa-linha' + (f.ativa ? ' sets-faixa-ativa' : '') + '">';
        html += '<span class="sets-faixa-cond">' + f.condition_amount + '+ peças</span>';
        html += '<span class="sets-faixa-valor">' + Utils.formatPower(f.valor * 1e9) + '</span>';
        if (f.ativa) {
          html += '<span class="sets-faixa-tag">você está aqui</span>';
        } else if (f.alcancada) {
          html += '<span class="sets-faixa-tag">já alcançada</span>';
        } else if (perda > 0) {
          html += '<span class="sets-faixa-perda">cairia aqui, perdendo ' + Utils.formatPower(perda * 1e9) + '</span>';
        }
        html += '</div>';
      });
      // faixa "0 peças" — o que se perde saindo do set inteiro
      if (p.valorAtual > 0) {
        html += '<div class="sets-faixa-linha">';
        html += '<span class="sets-faixa-cond">0 peças (fora do set)</span>';
        html += '<span class="sets-faixa-valor">0</span>';
        html += '<span class="sets-faixa-perda">remover o set inteiro perde ' + Utils.formatPower(p.valorAtual * 1e9) + '</span>';
        html += '</div>';
      }
      html += '</div>';

      if (p.proximaFaixa) {
        html += '<div class="sets-progresso-proxima">Faltam <strong>' + p.proximaFaixa.faltam + '</strong> peça' + (p.proximaFaixa.faltam > 1 ? 's' : '') + ' pra próxima faixa — ganho estimado: <strong>+' + Utils.formatPower(p.proximaFaixa.ganho * 1e9) + '</strong></div>';
      }

      html += '</div>';
    });

    html += '</div>';
    return html;
  },

  // O poder real (userData.powerData.current_power) vem direto da API do jogo — é o
  // valor confiável. Recalcular esse total do zero (bônus de coleção + de rack) é só
  // uma aproximação nossa, que nunca bate 100% com a fórmula interna do jogo. Por isso,
  // em vez de usar o valor recalculado diretamente, ancoramos no valor real e somamos
  // só a DIFERENÇA entre o pool simulado e o pool real (calculados com a mesma fórmula
  // aproximada dos dois lados) — assim, sem nenhuma mudança simulada, o resultado bate
  // exatamente com o poder real, e só muda pelo que o usuário de fato alterou.
  _setDaMiner: function(m) {
    if (typeof SetsData === 'undefined') return null;
    return SetsData.sets.find(set => set.miners.some(sm => this._matchSetPiece(sm, m))) || null;
  },

  // Encaixa o plano dentro do teto de poder, em duas fases.
  //
  // 1) TIRA sempre a miner de MENOR impacto, uma por vez, até caber. Parece ingênuo perto de
  //    "tira logo uma grande que resolve o excesso de uma vez", mas é justamente o contrário:
  //    ir de pouco em pouco é o que chega mais perto do teto, e ainda protege as peças de set
  //    sem precisar de regra especial — elas têm impacto altíssimo, então ficam naturalmente
  //    por último. (A versão anterior preferia "quem cobre o excesso sozinha" e, num teste com
  //    o Radio Set, sacrificava uma peça de +90% quando bastava tirar algumas miners comuns.)
  //
  // 2) RECOMPÕE: depois que o corte para, sobra folga até o teto — e às vezes MUITA folga,
  //    porque a última remoção pode ter derrubado uma faixa de set inteira. Essa fase tenta
  //    devolver miners do banco (das maiores pras menores) enquanto couberem no teto e no
  //    rack, recuperando poder que senão ficaria jogado fora.
  //
  // O poder é recalculado a cada passo porque tirar//pôr uma miner mexe nos bônus de coleção
  // e de set — ou seja, muda o impacto de todas as outras.
  _aplicarLimiteDePoder: function(rackAssignments, banco, racks, userData, limiteGH, rackCapacity) {
    const poderAtual = () => {
      const placed = Object.values(rackAssignments).flat();
      return placed.length ? this._calcularPoderEstimado(placed, racks, userData) : this._calcularPoderEstimado([], racks, userData);
    };

    let removidas = 0;
    let restantes = Object.values(rackAssignments).flat().length + 1;
    while (restantes-- > 0) {
      const placed = Object.values(rackAssignments).flat();
      if (!placed.length) break;
      if (this._calcularPoderEstimado(placed, racks, userData) <= limiteGH) break;

      this._anexarImpactosPool(placed, racks, userData);
      // No modo 'preservar', o que veio do inventário sai antes de qualquer instalada:
      // cortar uma instalada e manter uma nova seria uma troca, não um corte.
      const novas = this._preservandoInstaladas() ? placed.filter(m => m._minerIndexOriginal == null && !m._pecaDeSetFixa) : [];
      const alvo = (novas.length ? novas : placed).reduce((a, b) => (a._impact <= b._impact ? a : b));

      const lista = rackAssignments[alvo._rackId] || [];
      const i = lista.indexOf(alvo);
      if (i === -1) break;
      lista.splice(i, 1);
      if (rackCapacity) rackCapacity[alvo._rackId] = (rackCapacity[alvo._rackId] || 0) + (alvo.cells || 2);
      delete alvo._rackId;
      banco.push(alvo);
      removidas++;
    }

    // Fase 2 — só faz sentido com o controle de capacidade em mãos; peças de set ficam de
    // fora porque só valem no rack temático delas (mesma razão do preenchimento por
    // fragmentação no executarAutoOtimizacao).
    // No modo 'preservar', a vaga aberta pelo corte NÃO é vaga livre: ela era de uma miner
    // instalada.  Por isso só instalada volta (e só pro próprio rack, ver abaixo); o
    // inventário fica no banco.  Sem esse filtro, a recomposição ordenava tudo por poder e
    // enchia as vagas cortadas com miners novas do inventário, empurrando as instaladas pra
    // outros racks: justamente as trocas que o modo existe pra evitar.
    const preservar = this._preservandoInstaladas();
    let recolocadas = 0;
    if (rackCapacity && banco.length) {
      const candidatos = banco
        .map((m, idx) => ({ m, idx }))
        .filter(({ m }) => !this._setDaMiner(m))
        .filter(({ m }) => !preservar || m._minerIndexOriginal != null)
        .sort((a, b) => b.m.power - a.m.power);

      const jaUsados = new Set();
      candidatos.forEach(({ m, idx }) => {
        if (jaUsados.has(idx)) return;
        const cells = m.cells || 2;
        // No modo 'preservar', se ela é instalada (foi cortada aqui mesmo, ou já entrou no
        // banco instalada de algum passo anterior), tenta primeiro devolver pro PRÓPRIO
        // rack: jogar instalada pro primeiro rack qualquer com espaço faria essa recolocação
        // virar exatamente o tipo de troca sem sentido que _preservarPosicoesNaMesmaFaixa e
        // o preenchimento genérico já evitam em todo resto do fluxo.
        let rack = (preservar && m._rackIdOriginal)
          ? racks.find(r => r._id === m._rackIdOriginal && (rackCapacity[r._id] || 0) >= cells)
          : null;
        if (!rack && !preservar) rack = racks.find(r => (rackCapacity[r._id] || 0) >= cells);
        if (!rack) return;

        rackAssignments[rack._id].push({ ...m, _rackId: rack._id });
        const tentativa = Object.values(rackAssignments).flat();
        if (this._calcularPoderEstimado(tentativa, racks, userData) > limiteGH) {
          rackAssignments[rack._id].pop();
          return;
        }
        rackCapacity[rack._id] -= cells;
        jaUsados.add(idx);
        recolocadas++;
      });

      if (jaUsados.size) {
        const restantesNoBanco = banco.filter((_, idx) => !jaUsados.has(idx));
        banco.length = 0;
        banco.push(...restantesNoBanco);
      }
    }

    const placedFinal = Object.values(rackAssignments).flat();
    const poderFinal = poderAtual();
    return {
      removidas,
      recolocadas,
      // Poder fixo (games/temp) pode sozinho estourar o teto: aí nem esvaziar a sala resolve.
      inalcancavel: !placedFinal.length || poderFinal > limiteGH,
    };
  },

  // Racks com o MESMO bônus são intercambiáveis pro poder total — não importa qual rack
  // específico guarda qual miner dentro da mesma faixa, o resultado é idêntico. Mas o
  // preenchimento reordena tudo por valor a cada Auto-Otimizar, então uma sala já ótima
  // gerava "mover" pra praticamente toda miner instalada, sem ganho nenhum de poder (12 de
  // 12 miners numa sala de teste sem nada novo pra adicionar). Esta passada roda por ÚLTIMO,
  // depois que o algoritmo já decidiu QUEM fica em cada faixa (fill + corte + compactação):
  // dentro de cada faixa, devolve cada miner instalada pro rack onde ela já estava — só quem
  // é novo na faixa (adicionado, ou movido de outra faixa por uma troca que valeu a pena)
  // recebe um rack diferente. Não mexe em peça de set (_pecaDeSetFixa, já ancorada) nem no
  // poder total (mesmo conjunto de miners por faixa, só a rack específica dentro dela muda).
  _preservarPosicoesNaMesmaFaixa: function(rackAssignments, rackCapacity, camadasPorBonus) {
    camadasPorBonus.forEach(camada => {
      if (camada.length < 2) return; // 1 rack só na faixa: não há pra onde mover, nada a fazer

      const rackIds = camada.map(r => r._id);
      const rackIdSet = new Set(rackIds);
      const itens = [];

      rackIds.forEach(rid => {
        const ficam = [];
        (rackAssignments[rid] || []).forEach(item => {
          if (item._pecaDeSetFixa) { ficam.push(item); return; }
          itens.push(item);
          rackCapacity[rid] = (rackCapacity[rid] || 0) + (item.cells || 2);
        });
        rackAssignments[rid] = ficam;
      });
      if (!itens.length) return;

      const comOrigemNaFaixa = [];
      const resto = [];
      itens.forEach(item => {
        if (item._minerIndexOriginal != null && rackIdSet.has(item._rackIdOriginal)) {
          comOrigemNaFaixa.push(item);
        } else {
          resto.push(item);
        }
      });

      comOrigemNaFaixa.forEach(item => {
        const rid = item._rackIdOriginal;
        if (rackCapacity[rid] >= (item.cells || 2)) {
          rackAssignments[rid].push({ ...item, _rackId: rid });
          rackCapacity[rid] -= (item.cells || 2);
        } else {
          // Raro: o próprio rack original não tem mais espaço pra ela (fragmentação —
          // outro item de tamanho diferente ocupou a célula). Cai no preenchimento normal.
          resto.push(item);
        }
      });

      // Maiores primeiro: os itens saíram todos de uma vez lá em cima e voltam em outra
      // ordem, então encaixar as peças grandes enquanto o espaço ainda está inteiro evita
      // o caso em que duas de 1 célula ocupam onde uma de 2 caberia, e a de 2 fica sem lugar.
      resto.sort((a, b) => (b.cells || 2) - (a.cells || 2));
      resto.forEach(item => {
        for (const rid of rackIds) {
          if (rackCapacity[rid] >= (item.cells || 2)) {
            rackAssignments[rid].push({ ...item, _rackId: rid });
            rackCapacity[rid] -= (item.cells || 2);
            return;
          }
        }
        // Nenhum rack da faixa aceitou de volta.  Isso acontece por fragmentação: os itens
        // são retirados TODOS de uma vez lá em cima e recolocados em outra ordem, então uma
        // miner de 2 células pode não caber onde antes havia duas de 1.  Sem este retorno ao
        // rack de origem, a miner era silenciosamente DESCARTADA: sumia do plano sem ir pro
        // banco, levando junto o poder dela.  Numa conta real isso jogava fora 16 Eh/s e
        // deixava 251 células vazias, fazendo o modo "máximo poder" render MENOS que o
        // "preservar" quando havia teto de liga.
        const origem = item._rackId;
        if (origem && rackAssignments[origem]) {
          rackAssignments[origem].push({ ...item, _rackId: origem });
          rackCapacity[origem] = (rackCapacity[origem] || 0) - (item.cells || 2);
        }
      });
    });
  },

  // Reagrupa as miners GENÉRICAS **do inventário** (não instaladas, não peça de set) que
  // sobreviveram ao corte por limite de poder, nos racks de maior bônus disponíveis — em vez
  // de deixá-las onde sobraram por acaso do preenchimento original (que ocupa a sala inteira
  // achando que vai usar toda a capacidade, e sob um limite apertado sobra picado por dezenas
  // de racks distintos com 1-3 miners cada). Não mexe em `_pecaDeSetFixa` (só valem no rack
  // temático).  No modo 'preservar' também não mexe em miner JÁ INSTALADA: quem já estava na
  // sala não é candidata a reorganização por valor, só o corte pode tirá-la da sala, nunca
  // realocá-la pra outro rack "melhor".  Sem essa exclusão, esta função desfazia o trabalho
  // de executarAutoOtimizacao (que já devolve cada instalada pro próprio rack): ela varria
  // TODO sobrevivente genérico pra repacotar, arrastando junto quem nem tinha saído do lugar.
  // No modo 'maximo' a instalada entra na repacotagem normalmente, porque mover pra um rack
  // de bônus melhor é ganho de poder real.
  _compactarRacksGenericos: function(rackAssignments, rackCapacity, camadasPorBonus) {
    const preservar = this._preservandoInstaladas();
    const soltas = [];
    Object.keys(rackAssignments).forEach(rackId => {
      const ficam = [];
      rackAssignments[rackId].forEach(m => {
        if (m._pecaDeSetFixa || (preservar && m._minerIndexOriginal != null)) { ficam.push(m); return; }
        soltas.push(m);
        rackCapacity[rackId] += m.cells;
      });
      rackAssignments[rackId] = ficam;
    });
    if (!soltas.length) return;

    // mesma ordem/algoritmo do preenchimento original: maior poder primeiro, encaixa no
    // rack de maior bônus com espaço, esgotando cada rack antes de passar pro próximo.
    soltas.sort((a, b) => b.power - a.power);
    soltas.forEach(m => {
      for (const camada of camadasPorBonus) {
        let encaixou = false;
        for (const rack of camada) {
          if (rackCapacity[rack._id] >= m.cells) {
            rackAssignments[rack._id].push({ ...m, _rackId: rack._id });
            rackCapacity[rack._id] -= m.cells;
            encaixou = true;
            break;
          }
        }
        if (encaixou) break;
      }
    });
  },

  _calcularPoderEstimado: function(pool, racks, userData) {
    const poolAtualReal = (userData.roomData.miners || []).map(m => ({
      name: m.name,
      level: m.level_label || m.level,
      power: m.power,
      bonus_percent: m.bonus_percent || 0,
      _rackId: m.placement?.user_rack_id,
    }));

    const recalculadoAtual = this._poderBrutoRecalculado(poolAtualReal, racks);
    const recalculadoNovo = this._poderBrutoRecalculado(pool, racks);
    const delta = recalculadoNovo - recalculadoAtual;

    return userData.powerData.current_power + delta;
  },

  // Mesma técnica de âncora+delta do _calcularPoderEstimado, só que isolando SÓ a parte do
  // bônus (coleção + set) — sem base nem bônus de rack, pra bater com o que a API chama de
  // "bonus"/"bonus_percent" (ver js/ui/resumo.js) e dar pra comparar lado a lado com o real.
  _calcularBonusEstimado: function(pool, racks, userData) {
    const poolAtualReal = (userData.roomData.miners || []).map(m => ({
      name: m.name,
      level: m.level_label || m.level,
      power: m.power,
      bonus_percent: m.bonus_percent || 0,
      _rackId: m.placement?.user_rack_id,
    }));

    const bonusBruto = (p) => {
      const base = p.reduce((s, m) => s + m.power, 0);
      const seen = new Set();
      let bonusSum = 0;
      p.forEach(m => {
        const key = m.name.toLowerCase() + '|' + (m.level || m.level_label || '').toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          bonusSum += (m.bonus_percent || 0);
        }
      });
      const colecaoBonus = base * (bonusSum / 10000);
      const bonusDeSets = this._calcularBonusDeSetsNoPool(p, base, racks);
      return colecaoBonus + bonusDeSets.percent + bonusDeSets.flat;
    };

    const delta = bonusBruto(pool) - bonusBruto(poolAtualReal);
    const valor = (userData.powerData.bonus || 0) + delta;
    const baseSimulado = pool.reduce((s, m) => s + m.power, 0);
    const percentual = baseSimulado > 0 ? (valor / baseSimulado) * 100 : 0;

    return { valor, percentual };
  },

  // Mantido só como helper genérico ("essa miner pertence a algum set?") — a proteção real
  // de sets não usa mais isso: ver _statusDoSet/_racksDoSet (Auto-Otimizar) e
  // _impactoDeRemoverPecaDeSet (edição manual), que sabem calcular o bônus de verdade,
  // exigindo inclusive o rack temático certo do set.
  _isSetMiner: function(name) {
    if (typeof MINERS_DATABASE === 'undefined') return false;
    return !!MINERS_DATABASE.find(d => d.name.toLowerCase() === name.toLowerCase() && d.isInSet);
  },

  // Quanto (se algo) uma miner instalada específica (por índice em roomData.miners) protege
  // de bônus de set — usado pra avisar o usuário ANTES de remover manualmente, em vez de
  // simplesmente bloquear a ação. Retorna null se remover essa miner não derruba faixa
  // nenhuma (ela não é de set, ou é excedente e sobra o suficiente sem ela).
  _impactoDeRemoverPecaDeSet: function(userData, minerIndex) {
    if (typeof SetsData === 'undefined') return null;
    const racks = userData.roomData.racks || [];
    const roomMiners = userData.roomData.miners || [];
    const miner = roomMiners[minerIndex];
    if (!miner) return null;

    const setDoMiner = SetsData.sets.find(set => set.miners.some(sm => this._matchSetPiece(sm, miner)));
    if (!setDoMiner) return null;

    const racksDoSet = this._racksDoSet(setDoMiner, racks);
    // se essa miner nem está no rack certo do set, ela já não contava pro bônus — remover
    // não muda a faixa de nada.
    if (racksDoSet && !racksDoSet.has(miner.placement?.user_rack_id)) return null;

    const baseAtual = roomMiners.reduce((s, m) => s + m.power, 0);
    const valorDaFaixa = lvl => !lvl ? 0 : (lvl.percent_power ? baseAtual * (lvl.percent_power / 10000) : lvl.bonus_power);

    const instaladasAntes = roomMiners.map((m, i) => ({ name: m.name, power: m.power, index: i, _rackId: m.placement?.user_rack_id }));
    const instaladasDepois = instaladasAntes.filter(m => m.index !== minerIndex);

    const statusAntes = this._statusDoSet(setDoMiner, instaladasAntes, racksDoSet);
    const statusDepois = this._statusDoSet(setDoMiner, instaladasDepois, racksDoSet);
    const valorAntes = valorDaFaixa(statusAntes.tierAtivo);
    const valorDepois = valorDaFaixa(statusDepois.tierAtivo);
    if (valorDepois >= valorAntes) return null;

    const labelFaixa = lvl => !lvl ? 'nenhuma faixa' : (lvl.percent_power ? '+' + (lvl.percent_power / 100).toFixed(2) + '%' : Utils.formatPower(lvl.bonus_power * 1e9));

    return {
      setTitle: setDoMiner.title,
      faixaAntes: labelFaixa(statusAntes.tierAtivo),
      faixaDepois: labelFaixa(statusDepois.tierAtivo),
      perda: valorAntes - valorDepois,
    };
  },

  // O Auto-Otimizar sempre recalcula do ZERO a partir do estado real da sala — se já
  // houver simulação ativa aqui no Planejador (trocas manuais feitas nesta aba), ele
  // avisa e descarta, porque otimizar "em cima" de edições manuais parciais é ambíguo
  // (não dá pra saber quais o usuário quer preservar).
  executarAutoOtimizacao: function() {
    const userData = State.getUserData();
    if (!userData) return;

    if (this.sim.ativo && !confirm('Isso vai descartar as remoções/adições/trocas feitas até agora e recalcular a sala do zero. Continuar?')) {
      return;
    }
    this._sincronizarLimiteDoDOM();
    this.sim.resetar(userData);

    const racks = userData.roomData.racks || [];
    const limiteGH = this._tetoEmPoderTotal();
    const poderAtual = userData.powerData.current_power;
    const salaAtual = {
      rackAssignments: this.sim.rackAssignments,
      banco: this.sim.banco,
      poderEstimado: poderAtual,
      limiteInfo: limiteGH ? { limiteGH, removidas: 0, recolocadas: 0, inalcancavel: false } : null,
    };

    // 1) A primeira estimativa de base e multiplicador olha só o poder bruto e erra feio numa
    //    sala com muito bônus (medido em 2026-12-11: 465,7 Eh/s e 60x, contra 437,3 Eh/s e
    //    85,7x reais), o que supervaloriza % de bônus.  Por isso a seleção se repete usando os
    //    números do plano anterior, até estabilizar.  Roda sem o teto: com ele, a sala cortada
    //    daria uma base pequena demais como referência.
    const planos = [];
    let plano = this._montarPlano(userData, null, null);
    planos.push(plano);
    let estimativa = null;
    for (let volta = 0; volta < 6; volta++) {
      const nova = this._estimativaDoPool(Object.values(plano.rackAssignments).flat(), racks);
      const estavel = estimativa && Math.abs(nova.base / estimativa.base - 1) < 1e-4
        && Math.abs(nova.multiplicador / estimativa.multiplicador - 1) < 1e-4;
      if (estavel || !nova.base) break;
      estimativa = nova;
      plano = this._montarPlano(userData, estimativa, null);
      planos.push(plano);
    }

    // 2) Confere trocas com o cálculo exato, partindo do melhor plano E da sala atual.  Empate
    //    fica com a sala atual, então o resultado nunca é pior que ela.
    //    No 'maximo' a busca também muda miners instaladas de rack; no 'trocar' só vale a
    //    sala atual com trocas pelo inventário, sem reorganização.
    const modo = this._carregarModo();
    let melhor;
    if (modo === 'trocar') {
      melhor = this._refinarPorTrocas(salaAtual, racks, userData, { mover: false });
    } else {
      const mover = modo === 'maximo';
      const maiorPlano = planos.reduce((a, b) => b.poderEstimado > a.poderEstimado ? b : a);
      const refinadoPlano = this._refinarPorTrocas(maiorPlano, racks, userData, { mover });
      const refinadoAtual = this._refinarPorTrocas(salaAtual, racks, userData, { mover });
      melhor = refinadoPlano.poderEstimado > refinadoAtual.poderEstimado * (1 + 1e-6) ? refinadoPlano : refinadoAtual;
    }
    melhor.limiteInfo = salaAtual.limiteInfo;

    // 3) Passou do teto: aí sim monta com corte, e a sala atual só perde se couber algo melhor.
    if (limiteGH && melhor.poderEstimado > limiteGH) {
      const comTeto = [this._montarPlano(userData, null, limiteGH)];
      if (estimativa) comTeto.push(this._montarPlano(userData, estimativa, limiteGH));
      const cabem = comTeto.filter(p => p.poderEstimado <= limiteGH);
      melhor = cabem.length
        ? cabem.reduce((a, b) => b.poderEstimado > a.poderEstimado ? b : a)
        : comTeto.reduce((a, b) => b.poderEstimado < a.poderEstimado ? b : a);
      if (poderAtual <= limiteGH && (!cabem.length || melhor.poderEstimado <= poderAtual * (1 + 1e-6))) melhor = salaAtual;
    }

    const allPlaced = Object.values(melhor.rackAssignments).flat();
    this._limiteInfo = melhor.limiteInfo;
    this.sim.rackAssignments = melhor.rackAssignments;
    this.sim.banco = melhor.banco;
    this.sim.poderEstimado = melhor.poderEstimado;
    this.sim.totalPlaced = allPlaced.length;
    this.sim.totalPool = allPlaced.length + melhor.banco.length;
    this.sim.ativo = true;

    this._plannerMode = 'otimizado';
    this._selectedSlot = null;

    this._rerender();
  },

  // Poder base e multiplicador (1 + coleção + sets) reais de um conjunto de miners já alocado.
  _estimativaDoPool: function(pool, racks) {
    const vistos = new Set();
    let base = 0, bonus = 0;
    pool.forEach(m => {
      base += m.power;
      const key = m.name.toLowerCase() + '|' + (m.level || '').toLowerCase();
      if (!vistos.has(key)) { vistos.add(key); bonus += m.bonus_percent || 0; }
    });
    return { base, multiplicador: 1 + bonus / 10000 + this._fracaoDeSetsNoPool(pool, racks).pct };
  },

  // Busca local: troca miner da sala por miner do banco sempre que o poder EXATO sobe, até não
  // sobrar troca que ajude.  Peça de set também é testada em grupo (desmontar ou completar uma
  // faixa), porque uma a uma a troca parece ruim: a primeira já perde a faixa inteira.
  // No modo 'preservar', miner instalada nunca sai.
  // Com `opcoes.mover`, também leva miner instalada para rack de bônus maior (vaga livre ou
  // troca de lugar com outra), que é o ganho de reorganizar a sala.
  _refinarPorTrocas: function(plano, racks, userData, opcoes) {
    const mover = !!(opcoes && opcoes.mover);
    const preservar = this._preservandoInstaladas();
    const cel = m => m.cells || 2;
    const chave = m => m.name.toLowerCase() + '|' + (m.level || '').toLowerCase();
    const fator = {}, capacidade = {};
    racks.forEach(r => {
      fator[r._id] = (r.bonus || 0) / 10000;
      capacidade[r._id] = (r.rack_info?.width || 2) * (r.rack_info?.height || 3);
    });
    const ehPeca = m => typeof SetsData !== 'undefined' && SetsData.sets.some(set => set.miners.some(sm => this._matchSetPiece(sm, m)));
    const instancias = [];
    if (typeof SetsData !== 'undefined') {
      SetsData.sets.forEach(set => this._instanciasDoSet(set, racks).forEach(rackId => instancias.push({ set, rackId })));
    }
    const racksDeSet = new Set(instancias.map(i => i.rackId));

    let sala = [], banco = plano.banco.map(m => ({ ...m, _peca: ehPeca(m) }));
    Object.keys(plano.rackAssignments).forEach(rid => plano.rackAssignments[rid].forEach(m => sala.push({ ...m, _rackId: rid, _peca: ehPeca(m) })));
    const poder = lista => this._poderBrutoRecalculado(lista, racks);
    const podeSair = m => !preservar || m._minerIndexOriginal == null;
    const paraBanco = m => { const c = { ...m }; delete c._rackId; delete c._pecaDeSetFixa; return c; };
    const paraSala = (m, rackId, sai) => {
      const c = { ...m, _rackId: rackId };
      delete c._placementY; delete c._placementX;
      if (sai && sai._placementY != null) { c._placementY = sai._placementY; c._placementX = sai._placementX; }
      return c;
    };

    // Melhor movimento simples: trocar uma da sala por uma do banco, ou ocupar célula livre.
    const melhorSimples = (sl, bc, opcoes) => {
      const o = opcoes || {};
      const livre = { ...capacidade };
      let base = 0, rack = 0, bonus = 0;
      const qtd = {};
      sl.forEach(m => {
        livre[m._rackId] -= cel(m);
        base += m.power;
        rack += m.power * (fator[m._rackId] || 0);
        const k = chave(m);
        if (!qtd[k]) bonus += m.bonus_percent || 0;
        qtd[k] = (qtd[k] || 0) + 1;
      });
      const sets = this._fracaoDeSetsNoPool(sl, racks);
      const total = (b, bon, st, rk) => b * (1 + bon / 10000 + st.pct) + st.flat + rk;
      const agora = total(base, bonus, sets, rack);
      // uma amostra de cada miner distinta do banco basta
      const vistos = new Set(), opc = [];
      bc.forEach((m, i) => {
        if (o.bancoOk && !o.bancoOk(m)) return;
        const k = chave(m) + '|' + m.power + '|' + cel(m);
        if (!vistos.has(k)) { vistos.add(k); opc.push({ m, i, k: chave(m) }); }
      });
      let melhor = null;
      const avaliar = (rid, idxSai) => {
        const sai = idxSai == null ? null : sl[idxSai];
        const espaco = livre[rid] + (sai ? cel(sai) : 0);
        const kSai = sai && chave(sai);
        const bonusSem = bonus - (sai && qtd[kSai] === 1 ? (sai.bonus_percent || 0) : 0);
        const baseSem = base - (sai ? sai.power : 0);
        const f = fator[rid] || 0;
        const semSai = racksDeSet.has(rid) ? sl.filter((_, j) => j !== idxSai) : null;
        const setsSemSai = semSai && sai && sai._peca ? this._fracaoDeSetsNoPool(semSai, racks) : sets;
        opc.forEach(({ m, i, k }) => {
          if (cel(m) > espaco) return;
          const jaTem = (qtd[k] || 0) - (kSai === k ? 1 : 0) > 0;
          const st = semSai && m._peca ? this._fracaoDeSetsNoPool([...semSai, { ...m, _rackId: rid }], racks) : setsSemSai;
          const ganho = total(baseSem + m.power, bonusSem + (jaTem ? 0 : (m.bonus_percent || 0)), st, rack - (sai ? sai.power * f : 0) + m.power * f) - agora;
          if (!melhor || ganho > melhor.ganho) melhor = { ganho, idxSai, idxEntra: i, rid };
        });
      };
      racks.forEach(r => {
        if (o.rackId && r._id !== o.rackId) return;
        if (livre[r._id] > 0) avaliar(r._id, null);
      });
      if (!o.soLivre) sl.forEach((m, j) => {
        if (!podeSair(m) || (o.rackId && m._rackId !== o.rackId) || (o.salaOk && !o.salaOk(m))) return;
        if (capacidade[m._rackId] != null) avaliar(m._rackId, j);
      });
      // Mudar de rack só mexe no bônus de rack (base e coleção não mudam).  Racks de set ficam
      // de fora: ali a troca de lugar também mexe no set, e isso é com os movimentos em grupo.
      if (mover && !o.rackId && !o.soLivre && !o.bancoOk) {
        const movel = sl.map((m, j) => ({ m, j })).filter(({ m }) => !racksDeSet.has(m._rackId) && !m._peca && capacidade[m._rackId] != null);
        movel.forEach(({ m, j }) => {
          const fm = fator[m._rackId] || 0;
          racks.forEach(r => {
            if (racksDeSet.has(r._id) || livre[r._id] < cel(m)) return;
            const ganho = m.power * ((fator[r._id] || 0) - fm);
            if (!melhor || ganho > melhor.ganho) melhor = { ganho, tipo: 'mover', idx: j, rid: r._id };
          });
        });
        for (let a = 0; a < movel.length; a++) {
          for (let b = a + 1; b < movel.length; b++) {
            const x = movel[a].m, y = movel[b].m;
            if (cel(x) !== cel(y) || x._rackId === y._rackId) continue;
            const ganho = (x.power - y.power) * ((fator[y._rackId] || 0) - (fator[x._rackId] || 0));
            if (!melhor || ganho > melhor.ganho) melhor = { ganho, tipo: 'permutar', idx: movel[a].j, idx2: movel[b].j };
          }
        }
      }
      return melhor;
    };
    const aplicar = (sl, bc, mv) => {
      if (mv.tipo === 'mover') { sl[mv.idx] = paraSala(sl[mv.idx], mv.rid); return; }
      if (mv.tipo === 'permutar') {
        const x = sl[mv.idx], y = sl[mv.idx2];
        sl[mv.idx] = paraSala(x, y._rackId, y);
        sl[mv.idx2] = paraSala(y, x._rackId, x);
        return;
      }
      const entra = bc.splice(mv.idxEntra, 1)[0];
      if (mv.idxSai == null) { sl.push(paraSala(entra, mv.rid)); return; }
      const sai = sl[mv.idxSai];
      sl[mv.idxSai] = paraSala(entra, mv.rid, sai);
      bc.push(paraBanco(sai));
    };

    // Movimentos em grupo, um rack de set por vez.
    const gruposDeSet = () => {
      const tentativas = [];
      instancias.forEach(({ set, rackId }) => {
        const doSet = m => set.miners.some(sm => this._matchSetPiece(sm, m));
        const slotDe = m => set.miners.find(sm => this._matchSetPiece(sm, m));
        // a) desmontar: tira 2, 3, ... peças (as mais fracas primeiro) e preenche com outras
        const ordem = sala.filter(m => m._rackId === rackId && doSet(m) && podeSair(m)).sort((a, b) => a.power - b.power);
        for (let k = 2; k <= ordem.length; k++) {
          const tirar = new Set(ordem.slice(0, k));
          const sl = sala.filter(m => !tirar.has(m)), bc = banco.slice();
          const proibidas = new Set(ordem.slice(0, k).map(m => slotDe(m)));
          for (let n = 0; n < k * 2; n++) {
            const mv = melhorSimples(sl, bc, { rackId, soLivre: true, bancoOk: m => !doSet(m) || !proibidas.has(slotDe(m)) });
            if (!mv) break;
            aplicar(sl, bc, mv);
          }
          tirar.forEach(m => bc.push(paraBanco(m)));
          tentativas.push({ sl, bc });
        }
        // b) completar: põe as peças que faltam, sempre no lugar que perde menos
        const sl = sala.slice(), bc = banco.slice();
        for (let n = 0; n < set.miners.length; n++) {
          const tem = new Set(sl.filter(m => m._rackId === rackId && doSet(m)).map(m => slotDe(m)));
          const mv = melhorSimples(sl, bc, { rackId, salaOk: m => !doSet(m), bancoOk: m => doSet(m) && !tem.has(slotDe(m)) });
          if (!mv) break;
          aplicar(sl, bc, mv);
          tentativas.push({ sl: sl.slice(), bc: bc.slice() });
        }
      });
      return tentativas;
    };

    const inicial = poder(sala);
    let atual = inicial;
    const minimo = Math.abs(inicial) * 1e-6;  // ganho menor que isso não paga o trabalho da troca
    for (let passos = 0; passos < 300; passos++) {
      const mv = melhorSimples(sala, banco);
      if (mv && mv.ganho > minimo) {
        aplicar(sala, banco, mv);
        atual = poder(sala);
        continue;
      }
      const grupo = gruposDeSet().map(t => ({ ...t, p: poder(t.sl) })).reduce((a, b) => (!a || b.p > a.p) ? b : a, null);
      if (!grupo || grupo.p <= atual + minimo) break;
      sala = grupo.sl;
      banco = grupo.bc;
      atual = grupo.p;
    }

    // Cópia idêntica: se uma instalada foi pro banco e uma igual entrou do inventário, é a
    // própria instalada que fica (evita mandar tirar uma miner pra pôr outra igual).
    sala.forEach((m, i) => {
      if (m._minerIndexOriginal != null) return;
      const j = banco.findIndex(b => b._minerIndexOriginal != null && chave(b) === chave(m) && b.power === m.power && cel(b) === cel(m));
      if (j === -1) return;
      const c = { ...banco[j], _rackId: m._rackId };
      delete c._placementY; delete c._placementX;
      banco[j] = paraBanco(m);
      sala[i] = c;
    });

    const rackAssignments = {};
    Object.keys(plano.rackAssignments).forEach(rid => { rackAssignments[rid] = []; });
    sala.forEach(m => { delete m._peca; rackAssignments[m._rackId].push(m); });
    banco.forEach(m => { delete m._peca; });
    return { ...plano, rackAssignments, banco, poderEstimado: this._calcularPoderEstimado(sala, racks, userData) };
  },

  // Monta UM plano completo (seleção, encaixe nos racks e corte pelo teto) sem mexer na
  // simulação.  `estimativa` ({ base, multiplicador }) substitui a referência inicial por poder
  // bruto; `limiteGH` null monta sem teto.
  _montarPlano: function(userData, estimativa, limiteGH) {
    const racks = userData.roomData.racks || [];
    const roomMiners = userData.roomData.miners || [];
    const invMiners = UI_Inventario.minersCached || [];
    let limiteInfo = null;

    const racksOrdenados = [...racks].sort((a, b) => (b.bonus || 0) - (a.bonus || 0));
    const rackAssignments = {};
    const rackCapacity = {};
    racksOrdenados.forEach(r => {
      rackAssignments[r._id] = [];
      rackCapacity[r._id] = (r.rack_info?.width || 2) * (r.rack_info?.height || 3);
    });

    // Miners de set não são mais travadas (_fixo) — agora que o bônus de set entra na conta
    // (_calcularBonusDeSetsNoPool), a proteção vira um VALOR: cada peça que hoje é o mínimo
    // necessário pra manter a faixa de bônus atual de algum set ganha, na seleção, um reforço
    // de valor igual à faixa dividida pelo mínimo de peças — então o otimizador só troca essa
    // peça por outra coisa se a troca realmente compensar mais que perder a faixa inteira,
    // em vez de simplesmente proibir qualquer mexida (que era o comportamento antigo).
    const basePowerRealAtual = roomMiners.reduce((s, m) => s + m.power, 0);
    const valorProtecaoPorIndice = {};
    if (typeof SetsData !== 'undefined') {
      const instaladasComIndex = roomMiners.map((m, index) => ({ name: m.name, power: m.power, index, _rackId: m.placement?.user_rack_id }));
      SetsData.sets.forEach(set => {
        // POR INSTÂNCIA: cada rack físico do tipo do set dá seu próprio bônus, então cada
        // um precisa da sua própria proteção — juntar os racks aqui faria um rack completo
        // "cobrir" a exigência de mínimo do outro, e nenhum dos dois ficaria protegido de
        // verdade (ver comentário em _instanciasDoSet).
        this._instanciasDoSet(set, racks).forEach(rackId => {
          const racksDoSet = new Set([rackId]);
          const status = this._statusDoSet(set, instaladasComIndex, racksDoSet);
          if (!status.protegidoMinimo || !status.tierAtivo) return;
          // Faixas somam: tirar uma peça das protegidas derruba só a faixa MAIS ALTA (as de
          // baixo continuam), então o valor a proteger é o dessa faixa, não o acumulado.
          const faixaTopo = status.faixaMaisAlta;
          const valorDaFaixaAtual = faixaTopo.percent_power
            ? basePowerRealAtual * (faixaTopo.percent_power / 10000)
            : faixaTopo.bonus_power;
          const valorPorPeca = valorDaFaixaAtual / status.protegidoMinimo;
          const instaladas = instaladasComIndex
            .filter(m => m._rackId === rackId)
            .filter(m => status.pecasInstaladas.some(sm => this._matchSetPiece(sm, m)))
            .sort((a, b) => a.power - b.power);
          instaladas.slice(0, status.protegidoMinimo).forEach(m => {
            valorProtecaoPorIndice[m.index] = (valorProtecaoPorIndice[m.index] || 0) + valorPorPeca;
          });
        });
      });
    }

    // _minerIndexOriginal/_rackIdOriginal (instaladas) e _origemKey (do inventário) são a
    // convenção que o SimState (js/ui/simState.js) usa em qualquer instância — aqui só
    // preserva esses campos no pool pra manter esse rastreio dentro da simulação própria
    // do SmartRoom (this.sim), que é independente da simulação do Inventário.
    const pool = [];
    roomMiners.forEach((m, index) => {
      pool.push({
        name: m.name,
        level: m.level_label || m.level,
        power: m.power,
        bonus_percent: m.bonus_percent || 0,
        cells: m.width || 2,
        _minerIndexOriginal: index,
        _rackIdOriginal: m.placement?.user_rack_id,
        _valorProtecaoSet: valorProtecaoPorIndice[index] || 0,
        _placementY: m.placement?.y,
        _placementX: m.placement?.x,
      });
    });
    invMiners.forEach(m => {
      const qty = m.quantity || 1;
      const origemKey = UI_Inventario.getMinerUniqueId(m);
      for (let i = 0; i < qty; i++) {
        pool.push({
          name: m.name,
          level: m.level,
          power: m.power,
          bonus_percent: (m.bonus || 0) * 100,
          cells: m.cells || 2,
          _origemKey: origemKey,
          _adicionadaManual: true,
        });
      }
    });

    // Bônus de coleção é global: poderTotal = base*(1 + somaDosBonusUnicos/10000) + bônus de rack.
    // Isso tem DUAS consequências pro valor de cada candidata, e eu só considerava a primeira:
    //  1) Se ela for a primeira do seu nome+nível, ela ADICIONA um % novo à soma de bônus (valor
    //     proporcional à base inteira).
    //  2) TODA candidata — mesmo uma duplicata que não adiciona bônus nenhum — "pega carona" no
    //     bônus acumulado de TODAS as outras únicas já garantidas, porque o poder dela também é
    //     multiplicado por (1 + somaDosBonus/10000) no total final. Uma duplicata forte ganha
    //     bem mais do que o próprio poder dela sugere, exatamente por causa desse efeito — foi
    //     esse o motivo real de uma Plasma Ray duplicada (poder bruto baixo comparado a outras)
    //     valer muito mais na prática do que o cálculo anterior indicava.
    //
    // Por isso a referência agora estima os DOIS números de forma estável (poder base final E a
    // soma de bônus única que provavelmente vai entrar), escolhendo por poder bruto até a
    // capacidade acabar, e só depois calcula o valor de cada candidata com as duas partes.
    const capacidadeRestanteTotal = Object.values(rackCapacity).reduce((s, c) => s + c, 0);

    let capacidadeTeste = capacidadeRestanteTotal;
    let baseEstimadaFinal = 0;
    const vistosEstimativa = new Set();
    let bonusSumEstimado = 0;
    [...pool].sort((a, b) => b.power - a.power).forEach(m => {
      if (m.cells > capacidadeTeste) return;
      baseEstimadaFinal += m.power;
      capacidadeTeste -= m.cells;
      const key = m.name.toLowerCase() + '|' + (m.level || '').toLowerCase();
      if (!vistosEstimativa.has(key) && m.bonus_percent > 0) {
        bonusSumEstimado += m.bonus_percent;
        vistosEstimativa.add(key);
      }
    });
    if (estimativa) baseEstimadaFinal = estimativa.base;
    const multiplicadorBonus = estimativa ? estimativa.multiplicador : 1 + (bonusSumEstimado / 10000);

    // Empurrão de valor pra peças de set que faltam pra destravar a PRÓXIMA faixa de bônus
    // daquele set (ex: Royal Set tem +45% na faixa de 4 peças — se você tem 3 instaladas e
    // uma 4ª está disponível pra entrar, ela vale muito mais do que o poder dela sozinha
    // sugere). Só conta esse empurrão se TODAS as peças que faltam pra faixa realmente
    // estiverem disponíveis no pool agora — senão a faixa não seria alcançada de qualquer
    // jeito, e a candidata não deveria ganhar esse valor extra.
    const valorExtraSetPorChave = {};
    if (typeof SetsData !== 'undefined') {
      const instaladasAgora = roomMiners.map(m => ({ name: m.name, power: m.power, _rackId: m.placement?.user_rack_id }));
      SetsData.sets.forEach(set => {
        // POR INSTÂNCIA: com o cálculo antigo (racks mesclados), um rack já completo
        // "escondia" a necessidade do outro — o status via qtd=4 combinado e concluía que
        // a faixa máxima já tinha sido atingida em algum lugar, sem empurrar valor nenhum
        // pras peças que completariam um SEGUNDO rack vazio/parcial. Isso é o que fazia o
        // Auto-Otimizar encher o segundo rack com miners genéricas em vez das peças certas.
        this._instanciasDoSet(set, racks).forEach(rackId => {
          const racksDoSet = new Set([rackId]);
          const status = this._statusDoSet(set, instaladasAgora, racksDoSet);
          const jaTem = new Set(status.pecasInstaladas.map(sm => sm.title.toLowerCase() + '|' + sm.power));
          const faltantes = set.miners.filter(sm => !jaTem.has(sm.title.toLowerCase() + '|' + sm.power));
          if (!faltantes.length) return;

          const proximaFaixa = set.levels
            .filter(lvl => lvl.condition_amount > status.qtd)
            .sort((a, b) => a.condition_amount - b.condition_amount)[0];
          if (!proximaFaixa) return;

          const faltamPraProxima = proximaFaixa.condition_amount - status.qtd;
          const disponiveisNoPool = faltantes.filter(sm => pool.some(m => this._matchSetPiece(sm, m)));
          if (disponiveisNoPool.length < faltamPraProxima) return;

          // só vale a pena se ESSE rack ainda tiver célula livre suficiente pras peças que
          // faltam (elas só contam se ficarem especificamente nele).
          const celulasLivresNoRack = rackCapacity[rackId] || 0;
          const celulasNecessarias = disponiveisNoPool.slice(0, faltamPraProxima).reduce((s, sm) => {
            const m = pool.find(mm => this._matchSetPiece(sm, mm));
            return s + (m ? m.cells : 2);
          }, 0);
          if (celulasNecessarias > celulasLivresNoRack) return;

          const ganhoDaFaixa = proximaFaixa.percent_power
            ? baseEstimadaFinal * (proximaFaixa.percent_power / 10000)
            : proximaFaixa.bonus_power;
          const valorPorPeca = ganhoDaFaixa / faltamPraProxima;
          disponiveisNoPool.forEach(sm => {
            const key = sm.title.toLowerCase() + '|' + sm.power;
            valorExtraSetPorChave[key] = Math.max(valorExtraSetPorChave[key] || 0, valorPorPeca);
          });
        });
      });
    }

    // A ordem usada aqui (poder bruto) decide quem "seria" a primeira de cada nome+nível —
    // ou seja, a cópia mais forte de cada miner é quem garante o bônus, o que também é o
    // resultado mais lógico (não importa fisicamente qual cópia segura o bônus).
    const seen = new Set();
    [...pool].sort((a, b) => b.power - a.power).forEach(m => {
      const key = m.name.toLowerCase() + '|' + (m.level || '').toLowerCase();
      m._isUniqueBonus = !seen.has(key) && m.bonus_percent > 0;
      seen.add(key);
      const valorBaseComBonusAcumulado = m.power * multiplicadorBonus;
      const valorNovoBonus = m._isUniqueBonus ? (m.bonus_percent * (baseEstimadaFinal / 10000)) : 0;
      const valorExtraSet = valorExtraSetPorChave[m.name.toLowerCase() + '|' + m.power] || 0;
      m._valorSelecao = valorBaseComBonusAcumulado + valorNovoBonus + valorExtraSet + (m._valorProtecaoSet || 0);
    });

    // No modo 'preservar', miner JÁ INSTALADA não perde vaga pra candidata do inventário só
    // por valor: a seleção roda em duas fases, garantindo vaga pra todas as instaladas antes
    // de preencher o resto com o inventário.  A única coisa que ainda pode tirar uma
    // instalada da sala é o corte por limite de poder (_aplicarLimiteDePoder, que remove por
    // menor impacto, instalada ou não).
    // No modo 'maximo' é fila única por valor, instalada e inventário disputando igual, que
    // é o que extrai o máximo de poder da coleção.
    const preservar = this._preservandoInstaladas();
    const filas = preservar
      ? [pool.filter(m => m._minerIndexOriginal != null),
         pool.filter(m => m._minerIndexOriginal == null).sort((a, b) => b._valorSelecao - a._valorSelecao)]
      : [[...pool].sort((a, b) => b._valorSelecao - a._valorSelecao)];

    const incluidos = [];
    const bancoInicial = [];
    let capacidadeRestante = capacidadeRestanteTotal;
    filas.forEach(fila => fila.forEach(m => {
      if (capacidadeRestante >= m.cells) {
        incluidos.push(m);
        capacidadeRestante -= m.cells;
      } else {
        bancoInicial.push(m);
      }
    }));

    incluidos.sort((a, b) => b.power - a.power);

    // Peças de set têm destino de rack FIXO: só contam pro bônus do set se ficarem dentro do
    // rack temático dele (ex: Royal Set exige o rack "Royal Rack 8" especificamente) — por
    // isso não passam pelo preenchimento genérico por bônus (que poderia mandá-las pra
    // qualquer rack "melhor"), vão primeiro, direto pro(s) rack(s) certo(s) do próprio set.
    const instanciasPorSet = new Map();
    const setDaMiner = m => {
      if (typeof SetsData === 'undefined') return null;
      return SetsData.sets.find(set => set.miners.some(sm => this._matchSetPiece(sm, m))) || null;
    };

    const incluidosComRackFixo = [];
    const incluidosGerais = [];
    incluidos.forEach(m => {
      const set = setDaMiner(m);
      if (!set) { incluidosGerais.push(m); return; }
      if (!instanciasPorSet.has(set)) instanciasPorSet.set(set, this._instanciasDoSet(set, racks));
      const instancias = instanciasPorSet.get(set);
      if (instancias.length) {
        incluidosComRackFixo.push({ miner: m, set, instancias });
      } else {
        incluidosGerais.push(m);
      }
    });

    // Cada rack físico é seu PRÓPRIO set — não pode ganhar 2 cópias da mesma peça (isso não
    // soma pra faixa nenhuma) nem deixar essa 2ª cópia expulsar uma peça diferente que
    // faltava. `ocupadosPorRack` rastreia, por rack, quais peças do set (nome+poder, já que
    // as duas raridades de uma miner de set contam como entradas separadas) já estão lá.
    const ocupadosPorRack = {};
    incluidosComRackFixo.forEach(({ miner, set, instancias }) => {
      const slot = set.miners.find(sm => this._matchSetPiece(sm, miner));
      const slotKey = slot ? (slot.title.toLowerCase() + '|' + slot.power) : (miner.name.toLowerCase() + '|' + miner.power);

      // ordena: 1) volta pro rack original dela, se ainda não tiver essa peça; 2) prefere
      // um rack que AINDA não tem essa peça (fecha os que faltam antes de duplicar); 3) o
      // resto na ordem natural.
      const candidatos = [...instancias].sort((a, b) => {
        const aOrig = miner._rackIdOriginal === a, bOrig = miner._rackIdOriginal === b;
        if (aOrig !== bOrig) return aOrig ? -1 : 1;
        const aTem = (ocupadosPorRack[a] || (ocupadosPorRack[a] = new Set())).has(slotKey);
        const bTem = (ocupadosPorRack[b] || (ocupadosPorRack[b] = new Set())).has(slotKey);
        if (aTem !== bTem) return aTem ? 1 : -1;
        return 0;
      });

      let alocada = false;
      for (const rackId of candidatos) {
        if ((ocupadosPorRack[rackId] || (ocupadosPorRack[rackId] = new Set())).has(slotKey)) continue;
        if (rackCapacity[rackId] >= miner.cells) {
          // _pecaDeSetFixa marca quem tem destino de rack obrigatório — a repacotagem
          // que roda depois do corte por limite (ver _compactarRacksGenericos) precisa
          // saber quem NÃO pode ser movida dali.
          rackAssignments[rackId].push({ ...miner, _rackId: rackId, _pecaDeSetFixa: true });
          rackCapacity[rackId] -= miner.cells;
          ocupadosPorRack[rackId].add(slotKey);
          alocada = true;
          break;
        }
      }
      if (!alocada) bancoInicial.push(miner);
    });

    // Racks com o MESMO % de bônus (empate) são agrupados em "camadas" — o poder total não
    // muda dependendo de qual rack empatado guarda qual miner (a soma é igual), então dentro
    // de uma camada a ordem de preenchimento é livre pra escolher pelo critério que ajuda a
    // montar no jogo: cada camada é ordenada pela posição FÍSICA (sala, depois y, depois x —
    // igual a _agruparRacksPorSala/_agruparRacksPorLinha), e o preenchimento é SEQUENCIAL —
    // enche o primeiro rack físico da camada até a capacidade antes de tocar no próximo. Como
    // as miners chegam aqui em ordem de poder decrescente, isso resulta em: primeiro rack da
    // camada com as mais fortes, segundo rack com as próximas mais fracas, e assim por diante.
    const comparaPosicaoFisica = (a, b) => {
      const ra = a.placement?.room_level || 0, rb = b.placement?.room_level || 0;
      if (ra !== rb) return ra - rb;
      const ay = a.placement?.y || 0, by = b.placement?.y || 0;
      if (ay !== by) return ay - by;
      return (a.placement?.x || 0) - (b.placement?.x || 0);
    };
    const camadasPorBonus = [];
    racksOrdenados.forEach(rack => {
      const ultima = camadasPorBonus[camadasPorBonus.length - 1];
      if (ultima && (ultima[0].bonus || 0) === (rack.bonus || 0)) {
        ultima.push(rack);
      } else {
        camadasPorBonus.push([rack]);
      }
    });
    camadasPorBonus.forEach(camada => camada.sort(comparaPosicaoFisica));

    const alocarNoMelhorRackDisponivel = (miner) => {
      for (let c = 0; c < camadasPorBonus.length; c++) {
        const camada = camadasPorBonus[c];
        for (const rack of camada) {
          if (rackCapacity[rack._id] >= miner.cells) {
            rackAssignments[rack._id].push({ ...miner, _rackId: rack._id });
            rackCapacity[rack._id] -= miner.cells;
            return true;
          }
        }
      }
      return false;
    };

    // No modo 'preservar', miner GENÉRICA (não peça de set) que já estava instalada não
    // disputa rack por valor com ninguém: volta pro PRÓPRIO rack original, ponto.  Sem isso,
    // mesmo com "nunca evict por inventário" já valendo, duas instaladas ainda trocavam de
    // rack entre si (uma "vale mais" numa faixa de bônus melhor e empurra a outra pra pior),
    // que foram as trocas sem sentido reportadas ("Red Mask On" e "ProtoMiner" trocando de
    // lugar um com o outro).
    // No modo 'maximo' ninguém fica ancorado: todo mundo passa pelo preenchimento por valor.
    const instaladasGerais = [];
    const inventarioGerais = [];
    if (preservar) {
      incluidosGerais.forEach(m => (m._minerIndexOriginal != null ? instaladasGerais : inventarioGerais).push(m));
    } else {
      inventarioGerais.push(...incluidosGerais);
    }

    instaladasGerais.forEach(miner => {
      const rid = miner._rackIdOriginal;
      if (rid && rackCapacity[rid] != null && rackCapacity[rid] >= miner.cells) {
        rackAssignments[rid].push({ ...miner, _rackId: rid });
        rackCapacity[rid] -= miner.cells;
      } else {
        // Não deveria acontecer (é o próprio rack dela), mas por segurança, se o rack
        // sumiu ou não tem mais espaço, cai no preenchimento genérico como fallback.
        inventarioGerais.push(miner);
      }
    });

    // A seleção só olha a capacidade AGREGADA da sala, não qual rack específico tem espaço
    // (isso é fragmentação normal: a soma bate, mas nenhum rack individual sobrou com célula
    // livre suficiente pra essa miner específica). Sem o fallback pro banco, ela simplesmente
    // desaparecia do resultado — nem ficava alocada, nem voltava pro banco.
    inventarioGerais.forEach(miner => {
      if (!alocarNoMelhorRackDisponivel(miner)) bancoInicial.push(miner);
    });

    // Preenche buracos que sobraram por fragmentação: como a seleção lá em cima só olhava a
    // capacidade AGREGADA da sala, uma miner (tipicamente de 1 célula) podia cair no banco
    // mesmo havendo uma célula livre de verdade sobrando num rack específico — sem essa
    // varredura final, o rack ficava com um buraco vazio na tela enquanto o banco tinha uma
    // miner do tamanho certo esperando pra entrar exatamente ali. Não mexe em peças de set
    // (elas só valem a pena no rack temático delas — ver bloco de incluidosComRackFixo acima).
    racksOrdenados.forEach(rack => {
      let indice;
      while (rackCapacity[rack._id] > 0 && (indice = bancoInicial.findIndex(m => !setDaMiner(m) && m.cells <= rackCapacity[rack._id])) !== -1) {
        const [miner] = bancoInicial.splice(indice, 1);
        rackAssignments[rack._id].push({ ...miner, _rackId: rack._id });
        rackCapacity[rack._id] -= miner.cells;
      }
    });

    // Teto de poder: aplicado DEPOIS do preenchimento por fragmentação, senão aquele passo
    // encheria de volta os buracos que a limitação acabou de abrir.
    // Teto já convertido pra poder total (ver _tetoEmPoderTotal): o usuário digita o teto
    // da liga, mas o corte raciocina em total. Sem boost ativo os dois são iguais.
    if (limiteGH) {
      const info = this._aplicarLimiteDePoder(rackAssignments, bancoInicial, racks, userData, limiteGH, rackCapacity);

      // Repacotagem: o preenchimento acima ocupa a sala INTEIRA achando que vai usar toda a
      // capacidade — com um limite de poder apertado, o corte que acabou de rodar sobra
      // remanescentes espalhados pelos racks que por acaso ficaram de pé, em vez de
      // consolidados nos de maior bônus. Confirmado com dados reais: sem limite, o
      // preenchimento usa TODOS os racks disponíveis; com limite, sobram só ~20 miners, mas
      // espalhadas pelos MESMOS ~20 racks que sobreviveram por acaso — nenhuma tentativa de
      // juntar. Esta repassada pega só as miners GENÉRICAS (peça de set fica onde tem que
      // ficar — ver _pecaDeSetFixa) e refaz o encaixe do zero, denso, do rack de maior bônus
      // pro de menor — o mesmo algoritmo de preenchimento normal, só que rodando de novo
      // sobre quem sobreviveu ao corte.
      //
      // Isso tem um efeito colateral que quase virou bug: mover pra racks de bônus MELHOR
      // aumenta o poder total (mesma base, rack-bônus maior) — o corte acima calculou quantas
      // miners cabiam nas posições ANTIGAS (espalhadas), não nas novas (compactas). Por isso
      // repete o ciclo corte→repacotagem até estabilizar abaixo do teto: cada repacotagem só
      // pode SUBIR o poder (nunca desce), então o corte seguinte convergiu rápido nos testes
      // (1-2 voltas) — o teto de 6 é só segurança contra um caso patológico de oscilação.
      this._compactarRacksGenericos(rackAssignments, rackCapacity, camadasPorBonus);
      const poderAtualDaSala = () => {
        const placedAgora = Object.values(rackAssignments).flat();
        return placedAgora.length ? this._calcularPoderEstimado(placedAgora, racks, userData) : 0;
      };
      for (let volta = 0; volta < 6 && poderAtualDaSala() > limiteGH; volta++) {
        const extra = this._aplicarLimiteDePoder(rackAssignments, bancoInicial, racks, userData, limiteGH, rackCapacity);
        info.removidas += extra.removidas;
        info.recolocadas += extra.recolocadas;
        info.inalcancavel = extra.inalcancavel;
        this._compactarRacksGenericos(rackAssignments, rackCapacity, camadasPorBonus);
      }
      // Segurança: a repacotagem é a ÚNICA operação capaz de subir o poder (move miner pra
      // rack de bônus melhor) — se o laço acima esgotar as 6 voltas sem convergir (caso
      // patológico), a última coisa executada ali em cima ainda teria sido uma repacotagem,
      // podendo terminar acima do teto. Por isso fecha SEMPRE com um corte, nunca com
      // repacotagem — sacrifica um pouco de compactação nesse caso raro, mas nunca estoura.
      if (poderAtualDaSala() > limiteGH) {
        const extra = this._aplicarLimiteDePoder(rackAssignments, bancoInicial, racks, userData, limiteGH, rackCapacity);
        info.removidas += extra.removidas;
        info.recolocadas += extra.recolocadas;
        info.inalcancavel = extra.inalcancavel;
      }
      limiteInfo = { limiteGH, ...info };
    }

    // Última palavra sobre QUAL rack específico cada miner ocupa dentro da sua faixa de
    // bônus — depois que fill, corte e compactação já decidiram QUEM fica em cada faixa.
    // Sem isso, a lista de ações do Auto-Otimizar ficava cheia de "mover" que não mudam
    // poder nenhum, só trocam miners de lugar entre racks equivalentes.
    this._preservarPosicoesNaMesmaFaixa(rackAssignments, rackCapacity, camadasPorBonus);

    // Rack cujo conteúdo final é EXATAMENTE o mesmo conjunto de miners que já estava
    // instalado nele — nenhuma saiu, nenhuma entrou — fica com a posição física real
    // intacta. Sem essa checagem, o passo abaixo reordenava por poder e apagava
    // _placementY/_placementX em TODO rack, sempre, mesmo quando nada mudou de verdade:
    // a sala parecia "embaralhada" (miners trocando de slot dentro do mesmo rack) mesmo
    // quando o plano era idêntico ao que já estava instalado no jogo.
    const contagemOriginalPorRack = {};
    roomMiners.forEach(m => {
      const rid = m.placement?.user_rack_id;
      if (rid) contagemOriginalPorRack[rid] = (contagemOriginalPorRack[rid] || 0) + 1;
    });

    // Dentro de cada rack que MUDOU de verdade, ordena por poder decrescente (mais forte no
    // primeiro slot) e apaga a posição física antiga (_placementY/_placementX) — sem isso o
    // _renderRackCard ignoraria essa ordem e desenharia pela posição real de origem (ver
    // comentário em ordemExibicao), que não tem relação nenhuma com o resultado novo do
    // Auto-Otimizar.
    Object.keys(rackAssignments).forEach(rackId => {
      const itens = rackAssignments[rackId];
      const rackIntacto = itens.length > 0
        && itens.length === (contagemOriginalPorRack[rackId] || 0)
        && itens.every(m => m._minerIndexOriginal != null && m._rackIdOriginal === rackId);
      if (rackIntacto) return;

      itens.sort((a, b) => b.power - a.power);
      itens.forEach(m => {
        delete m._placementY;
        delete m._placementX;
      });
    });

    const allPlaced = Object.values(rackAssignments).flat();
    const poderEstimado = this._calcularPoderEstimado(allPlaced, racks, userData);
    return { rackAssignments, banco: bancoInicial, poderEstimado, limiteInfo };
  },

  resetarSimulacao: function() {
    const userData = State.getUserData();
    if (!userData) return;
    if (!confirm('Descartar remoções/adições/trocas e voltar pro estado real da sala?')) return;
    this.sim.resetar(userData);
    this._selectedSlot = null;
    this._rerender();
  },

  setPlannerMode: function(mode) {
    this._plannerMode = mode;
    this._selectedSlot = null;
    this._rerender();
  },

  // Impacto individual = quanto o poder total simulado cai se aquela miner específica
  // saísse do plano (considerando se ela é a única responsável pelo bônus de coleção do seu tipo).
  // Mesma lógica de Calculations.calcularImpactos, mas aplicada ao pool simulado do otimizador.
  _anexarImpactosPool: function(pool, racks, userData) {
    const base = pool.reduce((s, m) => s + m.power, 0);
    const rackFactorMap = {};
    racks.forEach(r => rackFactorMap[r._id] = (r.bonus || 0) / 10000);

    const primeiraOcorrencia = {};
    pool.forEach((m, i) => {
      const key = m.name.toLowerCase() + '|' + (m.level || m.level_label || '').toLowerCase();
      if (!(key in primeiraOcorrencia)) primeiraOcorrencia[key] = i;
    });

    let bonusPercentualTotal = 0;
    Object.keys(primeiraOcorrencia).forEach(key => {
      bonusPercentualTotal += (pool[primeiraOcorrencia[key]].bonus_percent || 0) / 10000;
    });

    const rackBonusAtual = pool.reduce((s, m) => s + m.power * (rackFactorMap[m._rackId] || 0), 0);
    // Bônus de set entra junto com o de coleção (% sobre a base) ou como valor fixo.  Sem isso,
    // tirar uma peça de set parecia barato: no teste de 2026-12-09 as duas notas do Royal Set
    // mostravam 60 Eh/s de Impacto e custaram 164 Eh/s no jogo (faltavam os +25% do set).
    const setsAtual = this._fracaoDeSetsNoPool(pool, racks);
    const poderAtualPool = base + base * (bonusPercentualTotal + setsAtual.pct) + setsAtual.flat + rackBonusAtual + (userData.powerData.games || 0) + (userData.powerData.temp || 0);

    pool.forEach((m, i) => {
      const key = m.name.toLowerCase() + '|' + (m.level || m.level_label || '').toLowerCase();
      const ehPrimeira = primeiraOcorrencia[key] === i;
      const minerBonusPercent = ehPrimeira ? ((m.bonus_percent || 0) / 10000) : 0;

      // só recalcula o set se ela for peça de algum set (barato pra todas as outras)
      const ehPecaDeSet = typeof SetsData !== 'undefined' && SetsData.sets.some(set => set.miners.some(sm => this._matchSetPiece(sm, m)));
      const setsSem = ehPecaDeSet ? this._fracaoDeSetsNoPool(pool.filter((_, j) => j !== i), racks) : setsAtual;

      const novaBase = base - m.power;
      const novoBonusPercentual = bonusPercentualTotal - minerBonusPercent + setsSem.pct;
      const novoBonusPower = novaBase * novoBonusPercentual + setsSem.flat;
      const perdaRack = m.power * (rackFactorMap[m._rackId] || 0);
      const novoRackBonus = rackBonusAtual - perdaRack;
      const novoPoderTotal = novaBase + novoBonusPower + novoRackBonus + (userData.powerData.games || 0) + (userData.powerData.temp || 0);

      m._impact = poderAtualPool - novoPoderTotal;
      m._primeira = ehPrimeira;
    });
  },

  _bancoFiltro: '',
  _bancoOrdenacao: 'power',

  _agruparBanco: function(banco) {
    const map = {};
    banco.forEach((m, i) => {
      const key = m.name + '|' + (m.level || m.level_label || '');
      if (!map[key]) map[key] = { ...m, count: 0 };
      map[key].count++;
    });
    let grupos = Object.values(map);

    if (this._bancoFiltro) {
      const termo = this._bancoFiltro.toLowerCase();
      grupos = grupos.filter(g => g.name.toLowerCase().includes(termo));
    }

    const modo = this._bancoOrdenacao;
    grupos.sort((a, b) => {
      if (modo === 'name') return a.name.localeCompare(b.name);
      if (modo === 'bonus') return ((b.bonus_percent || 0) - (a.bonus_percent || 0));
      return b.power - a.power; // 'power' (padrão)
    });
    return grupos;
  },

  // Compara o estado REAL (userData.roomData.miners, com _rackIdOriginal preservado pelo
  // SimState) contra o resultado simulado (this.sim.rackAssignments/banco) e devolve só as
  // diferenças de verdade — sem isso, pra montar a sala igual no jogo o usuário tinha que
  // comparar visualmente os dois grids miner por miner, o que é lento e fácil de errar.
  _gerarListaDeAcoes: function(userData) {
    const racks = userData.roomData.racks || [];

    // Vários racks podem ter o MESMO nome (ex: dois "Train Rack 8" — o nome parece ser
    // tipo+nível do rack, não um identificador único). Sem incluir sala+posição no rótulo,
    // uma troca entre dois racks "iguais" no nome fica ilegível ("tira do Train Rack 8,
    // bota no Train Rack 8") — com sala+posição, o usuário acha o rack certo na tela.
    const salaMap = this._agruparRacksPorSala(racks);
    const labelPorRackId = {};
    Object.keys(salaMap).forEach(salaKey => {
      salaMap[salaKey].forEach((r, i) => {
        labelPorRackId[r._id] = r.name + ' (Sala ' + salaKey + ', rack ' + (i + 1) + ')';
      });
    });
    const nomeDoRack = (rackId) => labelPorRackId[rackId] || 'rack desconhecido';

    const rackAssignments = this.sim.rackAssignments || {};
    const destinoPorIndice = {};
    Object.keys(rackAssignments).forEach(rackId => {
      rackAssignments[rackId].forEach(item => {
        if (item._minerIndexOriginal != null) destinoPorIndice[item._minerIndexOriginal] = rackId;
      });
    });

    const acoes = [];
    const roomMiners = userData.roomData.miners || [];
    roomMiners.forEach((m, index) => {
      const rackOrigemId = m.placement?.user_rack_id;
      const rackDestinoId = destinoPorIndice[index];
      const nivel = m.level_label || m.level;
      if (rackDestinoId == null) {
        acoes.push({ tipo: 'remover', nome: m.name, nivel, de: nomeDoRack(rackOrigemId) });
      } else if (String(rackDestinoId) !== String(rackOrigemId)) {
        acoes.push({ tipo: 'mover', nome: m.name, nivel, de: nomeDoRack(rackOrigemId), para: nomeDoRack(rackDestinoId) });
      }
    });

    // Qualquer item alocado que NÃO seja uma miner já instalada de verdade (_minerIndexOriginal)
    // precisa ser instalado — seja ela adicionada manualmente na tabela do Inventário
    // (_origemKey) ou puxada direto do inventário pelo próprio Auto-Otimizar (sem nenhum dos
    // dois campos). Checar só _origemKey aqui fazia essas últimas somem da lista: o
    // Auto-Otimizar alocava a miner na simulação, mas a instrução de "instalar" nunca
    // aparecia, e quem seguisse a lista à risca ficava com o rack vazio de verdade.
    Object.keys(rackAssignments).forEach(rackId => {
      rackAssignments[rackId].forEach(item => {
        if (item._minerIndexOriginal == null) {
          acoes.push({ tipo: 'adicionar', nome: item.name, nivel: item.level || item.level_label, para: nomeDoRack(rackId) });
        }
      });
    });

    return this._separarEmFases(acoes);
  },

  // Quebra as ações em DUAS fases: tira tudo primeiro, só depois bota tudo de volta.
  //
  // As versões anteriores misturavam os dois momentos numa linha só ("tira a X e bota a Y no
  // lugar dela, a Y vem do rack Z"), o que criava dependência circular: pra executar a linha 1
  // você precisava ter executado a linha 8 antes, que por sua vez dependia da linha 3. Com a
  // sala cheia não existe ordem que funcione linha a linha, porque não sobra célula livre pra
  // encaixar nada até alguma coisa sair.
  //
  // Esvaziando tudo primeiro o problema some: quando começa a fase 2, todas as vagas já
  // existem, e cada linha vira uma instrução independente, executável na ordem em que está.
  // Uma miner que só muda de rack ('mover') aparece nas duas fases: sai na 1, volta na 2.
  _separarEmFases: function(acoes) {
    // Ordena por sala/rack (extraídos do rótulo) pra agrupar o que acontece no mesmo rack:
    // no jogo você mexe num rack de cada vez, então pular de rack em rack a cada linha é o
    // que mais custa tempo.
    const chaveDeOrdem = (label) => {
      const m = /\(Sala (\d+), rack (\d+)\)/.exec(label || '');
      return m ? (parseInt(m[1]) * 1000 + parseInt(m[2])) : 999999;
    };

    const saidas = [];
    const entradas = [];
    acoes.forEach(a => {
      if (a.tipo === 'remover') {
        saidas.push({ nome: a.nome, nivel: a.nivel, de: a.de, voltaDepois: false });
      } else if (a.tipo === 'mover') {
        saidas.push({ nome: a.nome, nivel: a.nivel, de: a.de, voltaDepois: true });
        entradas.push({ nome: a.nome, nivel: a.nivel, para: a.para });
      } else if (a.tipo === 'adicionar') {
        entradas.push({ nome: a.nome, nivel: a.nivel, para: a.para });
      }
    });

    saidas.sort((x, y) => chaveDeOrdem(x.de) - chaveDeOrdem(y.de));
    entradas.sort((x, y) => chaveDeOrdem(x.para) - chaveDeOrdem(y.para));
    return { saidas, entradas };
  },

  toggleListaDeAcoes: function() {
    this._acoesExpandido = !this._acoesExpandido;
    this._rerender();
  },

  // Accordion fechado por padrão — a lista pode ter mais de 200 itens (uma reorganização
  // grande da sala inteira), então deixar tudo aberto sempre polui a tela. O estado de
  // aberto/fechado fica em `_acoesExpandido` (não um <details> nativo) porque o painel
  // inteiro é re-renderizado via innerHTML a cada ação (mover miner, etc.) — um <details>
  // perderia o "open" nesse replace; guardando o estado à parte, ele sobrevive ao re-render.
  _renderListaDeAcoes: function(userData) {
    const { saidas, entradas } = this._gerarListaDeAcoes(userData);
    const total = saidas.length + entradas.length;
    const aberto = this._acoesExpandido;
    let html = '<div class="room-planner-checklist">';
    html += '<div class="checklist-title" onclick="UI_RoomPlanner.toggleListaDeAcoes()">';
    html += '📋 Lista de ações pra montar isso no jogo <span class="checklist-count">' + total + '</span>';
    html += '<span class="checklist-toggle-icon">' + (aberto ? '▲' : '▼') + '</span>';
    html += '</div>';
    if (aberto) {
      if (total === 0) {
        html += '<p class="checklist-empty">Nada mudou de lugar, o estado simulado é igual ao real.</p>';
      } else {
        const item = (classe, texto) => '<label class="checklist-item ' + classe + '">'
          + '<input type="checkbox" onchange="this.parentElement.classList.toggle(\'checklist-feito\', this.checked)">'
          + '<span>' + texto + '</span></label>';

        html += '<div class="checklist-items">';
        if (saidas.length) {
          html += '<p class="checklist-fase">1️⃣ Tire TODAS estas da sala primeiro <span class="checklist-count">' + saidas.length + '</span></p>';
          saidas.forEach(s => {
            const nota = s.voltaDepois
              ? ' <span class="dim">(volta pra outro rack na etapa 2)</span>'
              : ' <span class="dim">(essa não volta, fica guardada)</span>';
            html += item('checklist-remover', 'Tira <strong>' + s.nome + '</strong> (' + s.nivel + ') do <strong>' + s.de + '</strong>' + nota);
          });
        }
        if (entradas.length) {
          html += '<p class="checklist-fase">2️⃣ Agora coloque estas nas vagas abertas <span class="checklist-count">' + entradas.length + '</span></p>';
          entradas.forEach(e => {
            html += item('checklist-adicionar', 'Bota <strong>' + e.nome + '</strong> (' + e.nivel + ') no <strong>' + e.para + '</strong>');
          });
        }
        html += '</div>';
      }
    }
    html += '</div>';
    return html;
  },

  _renderBanco: function() {
    const banco = this.sim.banco || [];
    let html = '<div class="room-planner-bench">';
    html += '<div class="bench-title">🗄️ Banco (miners disponíveis, ainda não alocadas) <span class="bench-count">' + banco.length + '</span></div>';

    if (banco.length === 0) {
      html += '<p class="planner-bench-empty">Nenhuma miner sobrando — tudo que coube já está alocado.</p>';
      html += '</div>';
      return html;
    }

    html += '<div class="bench-controls">';
    html += '<input type="text" class="bench-search" placeholder="🔎 Buscar miner..." value="' + this._bancoFiltro.replace(/"/g, '&quot;') + '" oninput="UI_RoomPlanner.setBancoFiltro(this.value)">';
    html += '<div class="bench-sort">';
    [
      { key: 'power', label: '⚡ Poder' },
      { key: 'bonus', label: '🎯 Bônus' },
      { key: 'name', label: '🔤 Nome' },
    ].forEach(({ key, label }) => {
      html += '<button class="bench-sort-btn' + (this._bancoOrdenacao === key ? ' active' : '') + '" onclick="UI_RoomPlanner.setBancoOrdenacao(\'' + key + '\')">' + label + '</button>';
    });
    html += '</div></div>';

    html += '<div class="bench-chips" id="roomPlannerBenchChips">';
    html += this._renderBenchChips();
    html += '</div>';

    html += '</div>';
    return html;
  },

  _renderBenchChips: function() {
    const banco = this.sim.banco || [];
    const grupos = this._agruparBanco(banco);
    if (grupos.length === 0) return '<p class="planner-bench-empty">Nenhuma miner encontrada pra "' + this._bancoFiltro + '".</p>';

    const userData = State.getUserData();
    const racks = userData?.roomData?.racks || [];
    const poolInstalado = Object.values(this.sim.rackAssignments || {}).flat();
    if (userData) this._anexarImpactoBanco(grupos, poolInstalado, racks, userData);

    let html = '';
    grupos.forEach(g => {
      const key = g.name + '|' + (g.level || g.level_label || '');
      const isSel = this._selectedSlot && this._selectedSlot.type === 'bench' && this._selectedSlot.key === key;
      const img = this._getMinerImage(g.name);
      const bonus = ((g.bonus_percent || 0) / 100);
      const impactoAttr = g._impact != null ? ' data-tip-impact="' + (g._impact >= 0 ? '+' : '') + Utils.formatPower(g._impact * 1e9) + '"' : '';
      html += '<div class="bench-chip' + (isSel ? ' bench-chip-selected' : '') + '" onclick="UI_RoomPlanner.onBenchChipClick(this)" data-bench-key="' + key + '"'
        + ' data-tip-status="' + g.name + ' (' + (g.level || g.level_label || '') + ')"'
        + ' data-tip-power="' + Utils.formatPower(g.power * 1e9) + '"'
        + ' data-tip-bonus="' + bonus.toFixed(2) + '%"'
        + impactoAttr + '>';
      html += img ? '<img class="bench-chip-img" src="' + img + '" alt="' + g.name + '">' : '';
      html += '<span class="bench-chip-name">' + g.name + '</span><span class="bench-chip-count">x' + g.count + '</span>';
      if (g._impact != null) {
        const cor = g._impact >= 0 ? '#4caf50' : '#f44336';
        html += '<span class="bench-chip-impact" style="color:' + cor + '">' + (g._impact >= 0 ? '+' : '') + Utils.formatPower(g._impact * 1e9) + '</span>';
      }
      html += '</div>';
    });
    return html;
  },

  // Impacto de cada grupo do banco = quanto o poder total subiria se UMA cópia daquela
  // miner entrasse no pool instalado agora, sem rack específico (por isso não soma bônus de
  // rack — só dá pra saber isso quando ela realmente for encaixada em algum). É o espelho de
  // _anexarImpactosPool (que calcula o quanto se PERDE tirando uma miner já instalada): aqui
  // calcula o quanto se GANHA colocando uma miner que ainda está fora.
  _anexarImpactoBanco: function(grupos, poolInstalado, racks, userData) {
    const base = poolInstalado.reduce((s, m) => s + m.power, 0);
    const rackFactorMap = {};
    racks.forEach(r => rackFactorMap[r._id] = (r.bonus || 0) / 10000);

    const chavesInstaladas = new Set();
    let bonusPercentualTotal = 0;
    poolInstalado.forEach(m => {
      const key = m.name.toLowerCase() + '|' + (m.level || m.level_label || '').toLowerCase();
      if (!chavesInstaladas.has(key)) {
        chavesInstaladas.add(key);
        bonusPercentualTotal += (m.bonus_percent || 0) / 10000;
      }
    });

    const rackBonusAtual = poolInstalado.reduce((s, m) => s + m.power * (rackFactorMap[m._rackId] || 0), 0);
    const extras = (userData.powerData.games || 0) + (userData.powerData.temp || 0);
    const setsAtual = this._fracaoDeSetsNoPool(poolInstalado, racks);
    const poderAtual = base + base * (bonusPercentualTotal + setsAtual.pct) + setsAtual.flat + rackBonusAtual + extras;

    grupos.forEach(g => {
      const key = g.name.toLowerCase() + '|' + (g.level || g.level_label || '').toLowerCase();
      const ehPrimeira = !chavesInstaladas.has(key);

      // Peça de set: supõe que ela entre no rack do próprio set (o único lugar onde conta) e
      // pega o melhor caso entre os racks desse set que existirem.  Se não houver rack do set,
      // nada muda.  Não confere se o rack tem célula livre: isso só se sabe ao encaixar.
      let setsCom = setsAtual;
      if (typeof SetsData !== 'undefined') {
        SetsData.sets.forEach(set => {
          if (!set.miners.some(sm => this._matchSetPiece(sm, g))) return;
          this._instanciasDoSet(set, racks).forEach(rackId => {
            const teste = this._fracaoDeSetsNoPool(poolInstalado.concat([{ name: g.name, power: g.power, _rackId: rackId }]), racks);
            if (teste.pct * base + teste.flat > setsCom.pct * base + setsCom.flat) setsCom = teste;
          });
        });
      }

      const novaBase = base + g.power;
      const novoBonusPercentual = bonusPercentualTotal + (ehPrimeira ? (g.bonus_percent || 0) / 10000 : 0) + setsCom.pct;
      const novoPoder = novaBase + novaBase * novoBonusPercentual + setsCom.flat + rackBonusAtual + extras;
      g._impact = novoPoder - poderAtual;
      g._primeira = ehPrimeira;
    });
  },

  setBancoFiltro: function(valor) {
    this._bancoFiltro = valor;
    const el = document.getElementById('roomPlannerBenchChips');
    if (el) el.innerHTML = this._renderBenchChips();
  },

  setBancoOrdenacao: function(modo) {
    this._bancoOrdenacao = modo;
    this._rerender();
  },

  onBenchChipClick: function(el) {
    if (!this.sim.inicializado) return;
    const key = el.dataset.benchKey;
    if (this._selectedSlot && this._selectedSlot.type === 'bench' && this._selectedSlot.key === key) {
      this._selectedSlot = null;
    } else {
      this._selectedSlot = { type: 'bench', key };
    }
    this._rerender();
  },

  onRackCellClick: function(el) {
    if (!this.sim.inicializado) return;
    const rackId = el.dataset.rackId;
    const isEmpty = el.dataset.empty === '1';
    const index = isEmpty ? -1 : parseInt(el.dataset.slotIndex, 10);

    if (!this._selectedSlot) {
      if (isEmpty) return;
      this._selectedSlot = { type: 'rack', rackId, index };
      this._rerender();
      return;
    }

    if (this._selectedSlot.type === 'bench') {
      const key = this._selectedSlot.key;
      this._selectedSlot = null;
      this._colocarDoBanco(key, { rackId, index });
      return;
    }

    const from = this._selectedSlot;
    this._selectedSlot = null;

    if (from.rackId === rackId && from.index === index) {
      this._rerender();
      return;
    }

    this._moverMinerOtimizado(from, { rackId, index });
  },

  onRemoverDoRack: function(rackId, index) {
    if (!this.sim.inicializado) return;
    const arr = this.sim.rackAssignments[rackId];
    const m = arr[index];
    if (!m) return;

    if (m._minerIndexOriginal != null) {
      const userData = State.getUserData();
      const impacto = this._impactoDeRemoverPecaDeSet(userData, m._minerIndexOriginal);
      if (impacto) {
        const msg = 'Remover essa miner derruba a faixa do set "' + impacto.setTitle + '" de ' + impacto.faixaAntes + ' pra ' + impacto.faixaDepois + ', perdendo ' + Utils.formatPower(impacto.perda * 1e9) + '. Continuar?';
        if (!confirm(msg)) return;
      }
    }

    arr.splice(index, 1);
    delete m._rackId;
    if (!this.sim.banco) this.sim.banco = [];
    this.sim.banco.push(m);
    this._selectedSlot = null;
    this._recalcularAutoResult();
  },

  _colocarDoBanco: function(key, to) {
    const userData = State.getUserData();
    const racks = userData.roomData.racks || [];
    const banco = this.sim.banco || [];
    const idx = banco.findIndex(m => (m.name + '|' + (m.level || m.level_label || '')) === key);
    if (idx === -1) return;
    const item = banco[idx];

    const capacidadeDoRack = (rackId) => {
      const r = racks.find(r => String(r._id) === String(rackId));
      return r ? (r.rack_info?.width || 2) * (r.rack_info?.height || 3) : 0;
    };

    const ra = this.sim.rackAssignments;

    if (to.index === -1) {
      const usado = ra[to.rackId].reduce((s, m) => s + this._cellsOf(m), 0);
      if (usado + this._cellsOf(item) > capacidadeDoRack(to.rackId)) {
        alert('Essa miner não cabe nesse rack.');
        return;
      }
      banco.splice(idx, 1);
      ra[to.rackId].push({ ...item, _rackId: to.rackId });
    } else {
      const toArr = ra[to.rackId];
      const antigo = toArr[to.index];
      if (!antigo) return;
      const usado = toArr.reduce((s, m) => s + this._cellsOf(m), 0) - this._cellsOf(antigo) + this._cellsOf(item);
      if (usado > capacidadeDoRack(to.rackId)) {
        alert('Essa miner não cabe nesse rack.');
        return;
      }
      banco.splice(idx, 1);
      toArr[to.index] = { ...item, _rackId: to.rackId };
      delete antigo._rackId;
      banco.push(antigo);
    }

    this.sim.banco = banco;
    this._recalcularAutoResult();
  },

  _moverMinerOtimizado: function(from, to) {
    const userData = State.getUserData();
    const racks = userData.roomData.racks || [];
    const capacidadeDoRack = (rackId) => {
      const r = racks.find(r => String(r._id) === String(rackId));
      return r ? (r.rack_info?.width || 2) * (r.rack_info?.height || 3) : 0;
    };

    const ra = this.sim.rackAssignments;
    const fromArr = ra[from.rackId];
    const minerFrom = fromArr[from.index];
    if (!minerFrom) return;

    if (to.index === -1) {
      if (to.rackId !== from.rackId) {
        const usadoDestino = ra[to.rackId].reduce((s, m) => s + this._cellsOf(m), 0);
        if (usadoDestino + this._cellsOf(minerFrom) > capacidadeDoRack(to.rackId)) {
          alert('Essa miner não cabe nesse rack.');
          return;
        }
        fromArr.splice(from.index, 1);
        ra[to.rackId].push({ ...minerFrom, _rackId: to.rackId });
      }
    } else {
      const toArr = ra[to.rackId];
      const minerTo = toArr[to.index];
      if (!minerTo) return;
      if (from.rackId === to.rackId) {
        fromArr[from.index] = minerTo;
        toArr[to.index] = minerFrom;
      } else {
        const usadoFrom = fromArr.reduce((s, m) => s + this._cellsOf(m), 0) - this._cellsOf(minerFrom) + this._cellsOf(minerTo);
        const usadoTo = toArr.reduce((s, m) => s + this._cellsOf(m), 0) - this._cellsOf(minerTo) + this._cellsOf(minerFrom);
        if (usadoFrom > capacidadeDoRack(from.rackId) || usadoTo > capacidadeDoRack(to.rackId)) {
          alert('Essa troca não cabe nos racks.');
          return;
        }
        fromArr[from.index] = { ...minerTo, _rackId: from.rackId };
        toArr[to.index] = { ...minerFrom, _rackId: to.rackId };
      }
    }

    this._recalcularAutoResult();
  },

  _recalcularAutoResult: function() {
    const userData = State.getUserData();
    this.sim.recalcular(userData);
    this.sim.ativo = true;
    this._rerender();
  },
};

window.UI_RoomPlanner = UI_RoomPlanner;
