/* Registro da disciplina escolhida para o acrescimo da avaliacao presencial
   e do codigo de confirmacao de presenca.

   Publicado como "app da web" do Google Apps Script, ligado a uma planilha
   PRIVADA do professor. O site estatico (#/resultado) chama este endpoint
   por POST; a planilha nunca fica publica.

   Abas da planilha:
     Alunos     colada a partir de privado/alunos_planilha.csv (gerado por
                ferramentas/gerar_resultados.py). Colunas: token_sha256,
                matricula, nome, ponto, disciplinas.
     Escolhas   criada aqui. Uma linha por aluno, com o registro vigente:
                disciplina e codigo de presenca.
     Historico  criada aqui. Toda gravacao, inclusive as trocas.

   Disciplina e codigo sao independentes: cada gravacao mexe so no campo que
   veio no pedido e preserva o outro. Por isso a linha pode existir com um
   dos dois vazio.

   Autenticacao: o navegador so obtem o token do aluno derivando-o de
   matricula, CPF e data de nascimento (ver gerar_resultados.py). A aba Alunos
   guarda apenas o SHA-256 do token, entao nem quem ler a planilha consegue
   se passar por um aluno.

   Configuracao: PRAZO (abaixo). Depois dele, consultas continuam
   funcionando, mas novas escolhas sao recusadas. null = sem prazo. */

var PRAZO = null;            /* ex.: '2026-11-30T23:59:59-03:00' */

var ABA_ALUNOS = 'Alunos';
var ABA_ESCOLHAS = 'Escolhas';
var ABA_HISTORICO = 'Historico';
var CABECALHO = ['atualizado_em', 'matricula', 'nome', 'ponto', 'disciplina',
                 'Cod. de Presença'];

/* Colunas tratadas como texto puro. A matricula perderia zeros a esquerda;
   o codigo e campo livre, e sem isso um aluno que digitasse "=IMPORTXML(...)"
   plantaria uma formula viva na planilha do professor. */
var COL_MATRICULA = 2;
var COL_DISCIPLINA = 5;
var COL_CODIGO = 6;
var MAX_CODIGO = 60;

function doGet() {
  return responder({ ok: true, servico: 'registro-disciplina' });
}

function doPost(e) {
  var corpo;
  try {
    corpo = JSON.parse(e.postData.contents);
  } catch (erro) {
    return responder({ ok: false, erro: 'requisicao_invalida' });
  }

  var token = String(corpo.token || '');
  if (!/^[0-9a-f]{32}$/.test(token)) {
    return responder({ ok: false, erro: 'nao_autorizado' });
  }
  var aluno = acharAluno(sha256(token));
  if (!aluno) return responder({ ok: false, erro: 'nao_autorizado' });

  if (corpo.acao === 'consultar') {
    return responder({ ok: true, escolha: escolhaAtual(aluno.matricula),
                       prazo: PRAZO, aberto: dentroDoPrazo() });
  }

  if (corpo.acao === 'registrar') {
    if (!dentroDoPrazo()) return responder({ ok: false, erro: 'prazo_encerrado' });

    /* null = campo ausente no pedido, mantem o que ja estava gravado. */
    var disciplina = null;
    if (corpo.disciplina !== undefined && corpo.disciplina !== null &&
        String(corpo.disciplina) !== '') {
      disciplina = String(corpo.disciplina);
      /* So vale uma das disciplinas da lista do aluno (aba Alunos), que ja
         vem sem TCC e Atividades Complementares. */
      if (aluno.disciplinas.indexOf(disciplina) === -1) {
        return responder({ ok: false, erro: 'disciplina_invalida' });
      }
    }

    /* Campo livre: nao ha lista de codigos para conferir. String vazia e
       pedido legitimo de apagar o codigo; objeto e array nao sao codigo e
       viram "campo ausente", para nao gravar "[object Object]". */
    var codigo = null;
    if (corpo.codigo !== undefined && corpo.codigo !== null &&
        typeof corpo.codigo !== 'object') {
      codigo = limparCodigo(corpo.codigo);
    }

    if (disciplina === null && codigo === null) {
      return responder({ ok: false, erro: 'nada_para_registrar' });
    }

    var trava = LockService.getScriptLock();
    trava.waitLock(10000);
    try {
      var escolha = gravar(aluno, disciplina, codigo);
      if (!escolha) return responder({ ok: false, erro: 'nada_para_registrar' });
      return responder({ ok: true, escolha: escolha, prazo: PRAZO,
                         aberto: true });
    } finally {
      trava.releaseLock();
    }
  }

  return responder({ ok: false, erro: 'acao_desconhecida' });
}

/* ------------------------------------------------------------- planilha */

function acharAluno(hash) {
  var folha = SpreadsheetApp.getActive().getSheetByName(ABA_ALUNOS);
  if (!folha) throw new Error('Aba "' + ABA_ALUNOS + '" nao existe.');
  var valores = folha.getDataRange().getDisplayValues();
  for (var i = 1; i < valores.length; i++) {
    if (valores[i][0] === hash) {
      return {
        matricula: valores[i][1],
        nome: valores[i][2],
        ponto: valores[i][3],
        disciplinas: valores[i][4] ? valores[i][4].split(' | ') : []
      };
    }
  }
  return null;
}

function aba(nome) {
  var planilha = SpreadsheetApp.getActive();
  var a = planilha.getSheetByName(nome);
  if (!a) a = planilha.insertSheet(nome);
  ajustarCabecalho(a);
  return a;
}

/* As abas criadas antes da coluna do codigo existirem tem cinco colunas. Sem
   isto o valor cairia numa coluna F sem titulo. Roda a cada chamada, mas so
   escreve quando o cabecalho esta diferente do esperado. */
function ajustarCabecalho(a) {
  var largura = a.getLastColumn();
  var atual = largura
    ? a.getRange(1, 1, 1, largura).getDisplayValues()[0]
    : [];
  var difere = false;
  for (var i = 0; i < CABECALHO.length; i++) {
    if (atual[i] !== CABECALHO[i]) { difere = true; break; }
  }
  if (!difere) return;
  a.getRange(1, 1, 1, CABECALHO.length).setValues([CABECALHO]);
  a.setFrozenRows(1);
  a.getRange(1, COL_MATRICULA, a.getMaxRows(), 1).setNumberFormat('@');
  a.getRange(1, COL_CODIGO, a.getMaxRows(), 1).setNumberFormat('@');
}

function escolhaAtual(matricula) {
  var valores = aba(ABA_ESCOLHAS).getDataRange().getDisplayValues();
  for (var i = 1; i < valores.length; i++) {
    if (valores[i][1] === matricula) {
      return { disciplina: valores[i][COL_DISCIPLINA - 1] || '',
               codigo: valores[i][COL_CODIGO - 1] || '',
               quando: valores[i][0] };
    }
  }
  return null;
}

/* disciplina e codigo em null significam "nao veio no pedido": o valor que
   ja estava na linha e preservado. Devolve null quando nao ha linha e nao ha
   nada para gravar nela. */
function gravar(aluno, disciplina, codigo) {
  var escolhas = aba(ABA_ESCOLHAS);
  var valores = escolhas.getDataRange().getDisplayValues();
  var alvo = 0;
  var antes = { disciplina: '', codigo: '' };
  for (var i = 1; i < valores.length; i++) {
    if (valores[i][1] === aluno.matricula) {
      alvo = i + 1;
      antes.disciplina = valores[i][COL_DISCIPLINA - 1] || '';
      antes.codigo = valores[i][COL_CODIGO - 1] || '';
      break;
    }
  }

  var d = disciplina === null ? antes.disciplina : disciplina;
  var c = codigo === null ? antes.codigo : codigo;
  if (!alvo && !d && !c) return null;

  var agora = Utilities.formatDate(new Date(), 'America/Sao_Paulo',
                                   'dd/MM/yyyy HH:mm:ss');
  var linha = [agora, aluno.matricula, aluno.nome, aluno.ponto, d, c];

  escreverLinha(escolhas, alvo || escolhas.getLastRow() + 1, linha);
  escreverLinha(aba(ABA_HISTORICO), aba(ABA_HISTORICO).getLastRow() + 1, linha);
  return { disciplina: d, codigo: c, quando: agora };
}

/* O formato de texto vai antes do valor: numa celula ja formatada como texto,
   o Sheets guarda "=ALGO" como literal em vez de criar a formula. */
function escreverLinha(folha, linha, valores) {
  folha.getRange(linha, COL_MATRICULA).setNumberFormat('@');
  folha.getRange(linha, COL_CODIGO).setNumberFormat('@');
  folha.getRange(linha, 1, 1, valores.length).setValues([valores]);
}

function limparCodigo(bruto) {
  var t = String(bruto === undefined || bruto === null ? '' : bruto);
  t = t.replace(/\s+/g, ' ').replace(/^ | $/g, '');
  return t.length > MAX_CODIGO ? t.substring(0, MAX_CODIGO) : t;
}

/* --------------------------------------------------------------- apoio */

function dentroDoPrazo() {
  return !PRAZO || new Date() <= new Date(PRAZO);
}

function sha256(texto) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
                                      texto, Utilities.Charset.UTF_8);
  return bytes.map(function (b) {
    return ('0' + (b & 0xff).toString(16)).slice(-2);
  }).join('');
}

function responder(objeto) {
  return ContentService.createTextOutput(JSON.stringify(objeto))
    .setMimeType(ContentService.MimeType.JSON);
}
