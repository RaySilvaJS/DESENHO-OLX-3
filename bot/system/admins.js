const { extrairDadosProduto } = require("../../js/produto.js");
const {
  enviarEmail,
  carregarDadosVendas,
  verificarSiteOnline,
  formatarMensagemSiteOffline,
} = require("../../js/envio-email.js");
const { enviarEmMassa } = require("../../js/envio-email.js");
const fs = require("fs");
const path = require("path");
const { ensureGroupJoined, resolveGroupId } = require("../../js/whatsapp-group");
const {
  apagarComprador,
  dataNascimentoValida,
  formatarNome,
  listarCompradores,
  salvarComprador,
} = require("./compradores");
const {
  carregarEvidencias,
  buscarEvidenciaPorNumero,
  resolverCaminhoArquivoEvidencia,
  filtrarEvidenciasPorGrupo,
} = require("../../js/evidencias");
const {
  lerEstadoManutencao,
  ativarManutencao,
  desativarManutencao,
} = require("../../js/manutencao");

// Sistema para rastrear mensagens que aguardam respostas de bots
if (!global.pendingResponses) {
  global.pendingResponses = {};
}

const config = require("../../config.json");
const configJSON = JSON.parse(fs.readFileSync("./config.json"));

// Função para obter ID único do usuário (considerando grupos)
function getUserId(mek, from) {
  // Em grupos, usar participant; em chats individuais, usar from
  return mek.key.participant || from;
}

module.exports = async (conn, mek, dataVendas) => {
  try {
    const from = mek.key.remoteJid;
    const userId = getUserId(mek, from);
    const type = Object.keys(mek.message).find(
      (key) =>
        !["senderKeyDistributionMessage", "messageContextInfo"].includes(key),
    );

    // PREFIXO
    const prefix = "/";

    // Sistema de produtos em edição
    if (!global.produtosEmEdicao) {
      global.produtosEmEdicao = {};
    }

    // Sistema para rastrear fluxo de email
    if (!global.fluxoEnvioEmail) {
      global.fluxoEnvioEmail = {};
    }

    // MENSAGENS
    const body =
      type === "conversation" && mek.message.conversation.startsWith(prefix)
        ? mek.message.conversation
        : type == "extendedTextMessage" &&
            mek.message[type].text.startsWith(prefix)
          ? mek.message[type].text
          : "";
    const budy =
      type === "conversation"
        ? mek.message.conversation
        : type === "extendedTextMessage"
          ? mek.message.extendedTextMessage.text
          : "";

    const comando = body
      ?.replace(prefix, "")
      .trim()
      .split(/ +/)
      .shift()
      .toLowerCase()
      .normalize("NFD")
      ?.replace(/[\u0300-\u036f]/gi, "");
    const isCmd = body.startsWith(prefix);
    const args = body.trim().split(/ +/).slice(1);

    // Verificar se é um link direto com prefixo (ex: /https://...)
    let comandoFinal = comando;
    let argsFinais = args;
    if (
      isCmd &&
      comando !== "url" &&
      comando !== "grupo" &&
      (body.includes("https://") || body.includes("http://"))
    ) {
      comandoFinal = "novo";
      argsFinais = [body.replace(prefix, "").trim()];
    }

    // Verificar se esta mensagem é uma resposta a um comando pendente
    checkIfResponseToCommand(conn, mek, budy);

    // Verificar se usuário está em modo de edição
    const usuarioEditando = global.produtosEmEdicao[userId];
    const usuarioNoFluxoEmail = global.fluxoEnvioEmail[userId];
    const respondendo =
      type === "conversation" || type === "extendedTextMessage";

    const enviar = async (text) => {
      console.log("Enviando mensagem:", text);
      return conn.sendMessage(from, { text }, { quoted: mek });
    };

    // Função para gerar código aleatório de 10 caracteres
    const gerarCodigo = () => {
      const caracteres = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      let codigo = "";
      for (let i = 0; i < 10; i++) {
        codigo += caracteres.charAt(
          Math.floor(Math.random() * caracteres.length),
        );
      }
      return codigo;
    };

    // Função para mascarar email
    const maskEmail = (email) => {
      if (typeof email !== "string" || !email.includes("@")) {
        return email || "—";
      }
      const [local, domain] = email.split('@');
      if (local.length <= 2) return email;
      const first = local[0];
      const last = local[local.length - 1];
      const stars = '*'.repeat(local.length - 2);
      return `${first}${stars}${last}@${domain}`;
    };

    // Caminho para o arquivo de vendas
    const caminhoArquivo = path.join(__dirname, "../../data/vendas.json");
    const caminhoCacheContatosAnuncios = path.join(
      __dirname,
      "../../data/cache_contatos_anuncios.json",
    );

    const EXPIRACAO_24H_MS = 24 * 60 * 60 * 1000; // 1 dia (opções 1 e 2)
    const EXPIRACAO_30MIN_MS = 30 * 60 * 1000;    // 30 minutos (opções 3, 4 e 5)

    const agendarExpiracaoVenda = (codigo, duracaoMs, motivo) => {
      const idx = dataVendas.findIndex((p) => p && p.codigo === codigo);
      if (idx === -1) return null;
      const agora = Date.now();
      const expiraEm = agora + duracaoMs;
      const horarioExpiracaoSP = new Date(expiraEm).toLocaleString("pt-BR", {
        timeZone: "America/Sao_Paulo",
      });
      dataVendas[idx].emailEnviadoEm = new Date(agora).toISOString();
      dataVendas[idx].expiraEm = expiraEm;
      dataVendas[idx].expiraEmSP = horarioExpiracaoSP;
      dataVendas[idx].motivoExpiracao = motivo;
      salvarDados();
      return { expiraEm, horarioExpiracaoSP };
    };

    // Função para salvar dados no arquivo JSON
    const salvarDados = () => {
      try {
        fs.writeFileSync(caminhoArquivo, JSON.stringify(dataVendas, null, 4));
        console.log("Dados salvos com sucesso em: " + caminhoArquivo);
        return true;
      } catch (erro) {
        console.error("Erro ao salvar dados:", erro);
        return false;
      }
    };

    const formatarListaCompradores = (compradores, prefixo = "") => {
      const opcoes = compradores
        .map(
          (comprador, indice) =>
            `${indice + 1}️⃣ ${comprador.nome} — ${comprador.dataNascimento}`,
        )
        .join("\n");
      return `${prefixo}👋 Você já usou estes compradores antes. Qual deseja usar?\n\n${opcoes}\n\n➕ Digite 0 para cadastrar um novo comprador`;
    };

    const perguntarComprador = async (edicao) => {
      let compradores;
      try {
        compradores = listarCompradores(userId).slice(0, 5);
      } catch (error) {
        console.error("Erro ao carregar histórico de compradores:", error);
        return enviar("⚠️ Não foi possível carregar o histórico de compradores.");
      }

      if (compradores.length === 0) {
        edicao.etapaComprador = "nome";
        return enviar(edicao.perguntas.comprador);
      }

      edicao.etapaComprador = "selecao";
      edicao.opcoesComprador = compradores;
      return enviar(formatarListaCompradores(compradores));
    };

    // Função para iniciar o processo de perguntas
    const iniciarPerguntas = (codigo, linkInicial = null) => {
      // Limpa qualquer fluxo anterior deste usuário para evitar que um
      // cadastro antigo (ex: aguardando PIX/taxa) sequestre as respostas
      // do novo cadastro, já que o fluxoEnvioEmail tem prioridade no roteamento.
      delete global.fluxoEnvioEmail[userId];

      const camposPerguntas = {
        linkProduto:
          "👀 Digite o *link do produto na OLX* (opcional, apenas pressione enter para pular):",
        produto: "📦 Digite o *nome do produto*:",
        valor: "💰 Digite o *valor do produto*:",
        "vendedor.nome": "👤 O nome do vendedor não foi encontrado. Digite-o:",
        "vendedor.localizacao":
          "📍 A localização do vendedor não foi encontrada. Digite-a:",
        comprador: "👤 Digite o *nome do comprador*:",
        email: "📧 Digite o *email de envio*:",
      };

      // Iniciar objeto de edição
      global.produtosEmEdicao[userId] = {
        codigo: codigo,
        etapaAtual: 0,
        campos: [
          "linkProduto",
          "produto",
          "valor",
          "comprador",
          "email",
        ],
        perguntas: camposPerguntas,
        dadosExtraidos: null,
        linkInicial: linkInicial,
      };

      // Fazer a primeira pergunta (sobre o link)
      const primeiroCampo = global.produtosEmEdicao[userId].campos[0];
      const primeiraPergunta = camposPerguntas[primeiroCampo];

      // Se houver link inicial, processar automaticamente
      if (linkInicial) {
        setTimeout(() => {
          processarResposta(linkInicial);
        }, 500);
      } else {
        // Enviar com pequeno atraso para garantir que a mensagem seja enviada após a confirmação
        setTimeout(() => {
          enviar(primeiraPergunta);
        }, 1000);
      }
    };

    // Função para definir valor no objeto usando path
    const setNestedValue = (obj, path, value) => {
      if (path.includes(".")) {
        const parts = path.split(".");
        let current = obj;

        for (let i = 0; i < parts.length - 1; i++) {
          if (!current[parts[i]]) current[parts[i]] = {};
          current = current[parts[i]];
        }

        current[parts[parts.length - 1]] = value;
      } else {
        obj[path] = value;
      }
      return obj;
    };

    const textoPareceLixoOLX = (valor) => {
      if (typeof valor !== "string") return false;
      const texto = valor.trim();
      if (!texto) return false;
      return /asks for your consent|use your personal data|consent to use|manage your data|how your data is used|cookie settings|cookie policy|privacy policy|accept all cookies|pol[ií]tica de privacidade|pol[ií]tica de cookies|seus dados pessoais|gerenciar dados|access denied|acesso negado|attention required|sorry, you have been blocked|cloudflare ray id|p[aá]gina n[aã]o encontrada/i.test(
        texto,
      );
    };

    const valorExtraidoValido = (valor) => {
      if (typeof valor !== "string") return false;

      const texto = String(valor).trim();
      const ePlaceholder =
        /(?:^|[\s:])(?:n[aã]o\s+(?:foi\s+)?(?:encontrad[oa]|localizad[oa]|identificad[oa]|informad[oa]|dispon[ií]vel)|indispon[ií]vel|n\/a|none|null|undefined|[-–—]+)(?:$|[\s.!?:])/i.test(
          texto,
        );

      return (
        texto !== "" &&
        !ePlaceholder &&
        !textoPareceLixoOLX(texto)
      );
    };

    const validarCamposAnuncio = (p) => {
      const problemas = [];
      const titulo = typeof p?.produto === "string" ? p.produto.trim() : "";
      if (!titulo || !valorExtraidoValido(titulo) || titulo.length < 3) {
        problemas.push({
          campo: "produto",
          pergunta: "📦 Digite o *nome correto do produto*:",
          resumo: textoPareceLixoOLX(titulo)
            ? `• *Nome do produto* parece aviso de privacidade/erro da OLX`
            : `• *Nome do produto* não foi encontrado ou está inválido`,
        });
      }

      const valorNum = Number(p?.valor);
      if (!Number.isFinite(valorNum) || valorNum <= 0) {
        problemas.push({
          campo: "valor",
          pergunta: "💰 Digite o *valor correto do produto* (ex: 150 ou 1.500,00):",
          resumo: "• *Valor* está zerado ou não foi encontrado",
        });
      }

      const vendedorNome =
        typeof p?.vendedor?.nome === "string" ? p.vendedor.nome.trim() : "";
      if (
        !vendedorNome ||
        !valorExtraidoValido(vendedorNome) ||
        vendedorNome.length < 2 ||
        /sobre o anunciante|conta verificada|ver perfil/i.test(vendedorNome)
      ) {
        problemas.push({
          campo: "vendedor.nome",
          pergunta: "👤 Digite o *nome correto do vendedor*:",
          resumo: "• *Nome do vendedor* não foi encontrado ou está inválido",
        });
      }

      const localizacao =
        typeof p?.vendedor?.localizacao === "string"
          ? p.vendedor.localizacao.trim()
          : "";
      if (!localizacao || !valorExtraidoValido(localizacao) || localizacao.length < 4) {
        problemas.push({
          campo: "vendedor.localizacao",
          pergunta: "📍 Digite a *localização/endereço correto*:",
          resumo: "• *Localização* não foi encontrada ou está inválida",
        });
      }

      return problemas;
    };

    const validarDadosCompletosParaEnvio = (
      p,
      {
        emailOverride = null,
        compradorOverride = null,
        exigirEmail = true,
        exigirComprador = true,
      } = {},
    ) => {
      const problemas = validarCamposAnuncio(p);

      const compradorFinal = String(
        compradorOverride ?? p?.comprador ?? "",
      ).trim();
      if (exigirComprador && (!compradorFinal || textoPareceLixoOLX(compradorFinal))) {
        problemas.push({
          campo: "comprador",
          pergunta: "👥 Digite o *nome do comprador*:",
          resumo: "• *Nome do comprador* não foi informado ou está inválido",
        });
      }

      const emailFinal = String(emailOverride ?? p?.email ?? "").trim();
      if (exigirEmail && (!emailFinal || !emailValido(emailFinal))) {
        problemas.push({
          campo: "email",
          pergunta: "📧 Digite o *e-mail de envio*:",
          resumo: "• *E-mail* não foi informado ou está inválido",
        });
      }

      return problemas;
    };

    const converterPrecoExtraido = (valor) => {
      if (
        typeof valor !== "number" &&
        !valorExtraidoValido(valor)
      ) {
        return NaN;
      }

      const texto = String(valor).trim().replace(/[^\d,.-]/g, "");
      const normalizado = texto.includes(",")
        ? texto.replace(/\./g, "").replace(",", ".")
        : /^\d{1,3}(?:\.\d{3})+$/.test(texto)
          ? texto.replace(/\./g, "")
          : texto;

      return Number(normalizado);
    };

    const adicionarCamposAusentes = (edicao, campos) => {
      const novosCampos = campos.filter(
        (campo) => !edicao.campos.includes(campo),
      );
      if (novosCampos.length === 0) return;

      const indiceComprador = edicao.campos.indexOf("comprador");
      if (indiceComprador === -1) {
        edicao.campos.push(...novosCampos);
      } else {
        edicao.campos.splice(indiceComprador, 0, ...novosCampos);
      }
    };

    const normalizarUrlAnuncio = (url) => {
      try {
        const urlSemPrefixo = String(url)
          .trim()
          .replace(/^\/+(?=https?:\/\/)/i, "");
        const endereco = new URL(urlSemPrefixo);
        const dominioOlx = /(^|\.)olx\.com(?:\.br)?$/i.test(
          endereco.hostname,
        );
        const idAnuncio = endereco.pathname.match(/(?:^|[-/])(\d{8,})\/?$/);

        if (dominioOlx && idAnuncio) {
          return `olx:${idAnuncio[1]}`;
        }

        const caminho = endereco.pathname.replace(/\/+$/, "");
        return `${endereco.protocol}//${endereco.hostname.toLowerCase()}${caminho}`;
      } catch {
        return null;
      }
    };

    const emailValido = (email) =>
      typeof email === "string" &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

    const lerContatoAnuncioSalvo = (idUsuario, url) => {
      const chaveUrl = normalizarUrlAnuncio(url);
      if (!chaveUrl) return null;

      let cache;
      try {
        cache = JSON.parse(
          fs.readFileSync(caminhoCacheContatosAnuncios, "utf8"),
        );
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }

      const contato = cache[String(idUsuario)]?.[chaveUrl];
      if (!contato || typeof contato !== "object") return null;

      return {
        comprador: valorExtraidoValido(contato.comprador)
          ? contato.comprador.trim()
          : "",
        email: emailValido(contato.email) ? contato.email.trim() : "",
      };
    };

    const salvarContatoAnuncio = (idUsuario, url, comprador, email) => {
      const chaveUrl = normalizarUrlAnuncio(url);
      if (!chaveUrl || !valorExtraidoValido(comprador) || !emailValido(email)) {
        return false;
      }

      let cache = {};
      try {
        cache = JSON.parse(
          fs.readFileSync(caminhoCacheContatosAnuncios, "utf8"),
        );
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }

      const chaveUsuario = String(idUsuario);
      if (!cache[chaveUsuario]) cache[chaveUsuario] = {};
      cache[chaveUsuario][chaveUrl] = {
        comprador: comprador.trim(),
        email: email.trim(),
      };

      fs.mkdirSync(path.dirname(caminhoCacheContatosAnuncios), {
        recursive: true,
      });
      fs.writeFileSync(
        caminhoCacheContatosAnuncios,
        JSON.stringify(cache, null, 2),
        "utf8",
      );
      return true;
    };

    const localizarDadosAnuncioSalvos = (url, codigoAtual) => {
      const chaveUrl = normalizarUrlAnuncio(url);
      if (!chaveUrl) return null;

      return dataVendas
        .slice()
        .reverse()
        .find((item) => {
          if (
            item.codigo === codigoAtual ||
            normalizarUrlAnuncio(item.linkProduto) !== chaveUrl
          ) {
            return false;
          }

          const preco = Number(item.valor);
          return (
            valorExtraidoValido(item.produto) ||
            (Number.isFinite(preco) && preco > 0) ||
            valorExtraidoValido(item.vendedor?.nome) ||
            valorExtraidoValido(item.vendedor?.localizacao) ||
            (Array.isArray(item.imagem) && item.imagem.length > 0)
          );
        });
    };

    const iniciarFluxoEnvioEmail = async (
      edicao,
      produtoIndex,
      mekKeyOriginal,
    ) => {
      const produto = dataVendas[produtoIndex];
      const emailAtual =
        typeof produto?.email === "string" ? produto.email.trim() : "";
      if (!emailValido(emailAtual)) {
        delete global.produtosEmEdicao[userId];
        return enviar(
          "⚠️ E-mail de envio não informado ou inválido. Envie o anúncio novamente com /novo e preencha o campo 6️⃣ E-mail.",
        );
      }

      global.fluxoEnvioEmail[userId] = {
        etapa: 2,
        nomeComprador: produto.comprador,
        emailEnvio: emailAtual,
        codigoProduto: edicao.codigo,
        mekKeyOriginal,
      };

      delete global.produtosEmEdicao[userId];
      if (edicao.dataNascimentoHistorico) {
        return processarRespostaFluxoEmail(edicao.dataNascimentoHistorico);
      }

      return enviar("Qual a data de nascimento do comprador?");
    };

    // Monta e envia o menu de revisão dos dados salvos ou recém-extraídos
    const enviarMenuEdicaoDados = async (produtoIndex, opcoes = {}) => {
      const p = dataVendas[produtoIndex];
      const edicao = global.produtosEmEdicao[userId];
      const precoSalvo = Number(p.valor);
      const emailMascarado = p.email ? maskEmail(p.email) : "—";
      const modoRevisao = opcoes.modoRevisao || edicao.modoRevisao || "anuncio_salvo";
      const problemas = validarCamposAnuncio(p);
      const camposComErro = new Set(problemas.map((item) => item.campo));
      const alertasExtras = Array.isArray(opcoes.alertasExtras)
        ? opcoes.alertasExtras
        : [];

      const linhas = [];
      if (problemas.length > 0 || alertasExtras.length > 0) {
        linhas.push(`⚠️ *ATENÇÃO — Confira os dados antes de continuar!*`);
        for (const item of problemas) {
          linhas.push(item.resumo);
        }
        for (const alerta of alertasExtras) {
          linhas.push(alerta);
        }
        linhas.push(``);
      }

      const tituloMenu =
        modoRevisao === "novo_extracao"
          ? `📋 *Confira os dados extraídos do anúncio:*`
          : `📋 *Dados salvos do anúncio:*`;

      linhas.push(
        tituloMenu,
        ``,
        `1️⃣ 📦 Produto: ${p.produto && !camposComErro.has("produto") ? p.produto : "⚠️ — (corrija)"}`,
        `2️⃣ 💰 Valor: ${Number.isFinite(precoSalvo) && precoSalvo > 0 ? `R$ ${precoSalvo.toLocaleString("pt-BR", { minimumFractionDigits: 2 })}` : "⚠️ R$ 0,00 (corrija)"}`,
        `3️⃣ 👤 Vendedor: ${p.vendedor?.nome && !camposComErro.has("vendedor.nome") ? p.vendedor.nome : "⚠️ — (corrija)"}`,
        `4️⃣ 📍 Localização: ${p.vendedor?.localizacao && !camposComErro.has("vendedor.localizacao") ? p.vendedor.localizacao : "⚠️ — (corrija)"}`,
        `5️⃣ 👥 Comprador: ${p.comprador || "—"}`,
        `6️⃣ 📧 E-mail: ${emailMascarado}`,
        ``,
        `✏️ Digite o *número* do campo que deseja trocar/corrigir`,
        `✅ ou *0* para confirmar e continuar`,
      );

      edicao.aguardandoMenuEdicaoDados = true;
      edicao.modoRevisao = modoRevisao;
      return enviar(linhas.join("\n"));
    };

    const abrirRevisaoParaCorrecao = async (
      produtoIndex,
      alertasExtras = [],
    ) => {
      const p = dataVendas[produtoIndex];
      const fluxoAtual = global.fluxoEnvioEmail[userId];
      delete global.fluxoEnvioEmail[userId];
      global.produtosEmEdicao[userId] = {
        codigo: p.codigo,
        etapaAtual: 0,
        campos: ["linkProduto", "produto", "valor", "comprador", "email"],
        perguntas: {},
        dadosExtraidos: null,
        linkInicial: p.linkProduto || null,
        dataNascimentoHistorico:
          p.dataNascimento || fluxoAtual?.dataNascimento || null,
        aguardandoMenuEdicaoDados: true,
        modoRevisao: "anuncio_salvo",
      };
      return enviarMenuEdicaoDados(produtoIndex, {
        modoRevisao: "anuncio_salvo",
        alertasExtras,
      });
    };

    // Processar resposta de edição
    const processarResposta = async (resposta) => {
      const edicao = global.produtosEmEdicao[userId];

      // ── Interceptar menu de revisão de dados salvos ──────────────────────
      if (edicao.aguardandoMenuEdicaoDados) {
        const produtoIndex = dataVendas.findIndex(
          (p) => p.codigo === edicao.codigo,
        );

        // Usuário estava editando um campo específico do menu
        if (edicao.campoMenuEmEdicao) {
          const campo = edicao.campoMenuEmEdicao;
          delete edicao.campoMenuEmEdicao;

          if (produtoIndex !== -1) {
            if (campo === "valor") {
              const num = converterPrecoExtraido(resposta.trim());
              if (!Number.isFinite(num) || num <= 0) {
                edicao.campoMenuEmEdicao = campo;
                return enviar("❌ Valor inválido. Digite apenas o número (ex: 150 ou 1.500,00):");
              }
              dataVendas[produtoIndex].valor = num;
            } else if (campo === "email") {
              if (!emailValido(resposta.trim())) {
                edicao.campoMenuEmEdicao = campo;
                return enviar("❌ E-mail inválido. Tente novamente:");
              }
              dataVendas[produtoIndex].email = resposta.trim();
              edicao.emailReutilizado = true;
            } else if (campo === "comprador") {
              const nomeFormatado = formatarNome(resposta.trim());
              if (!nomeFormatado) {
                edicao.campoMenuEmEdicao = campo;
                return enviar("❌ Nome inválido. Tente novamente:");
              }
              dataVendas[produtoIndex].comprador = nomeFormatado;
              // Atualizar data de nascimento do histórico se existir
              try {
                const nomeNorm = nomeFormatado.toLocaleLowerCase("pt-BR");
                const compradorHist = listarCompradores(userId).find(
                  (c) => formatarNome(c.nome).toLocaleLowerCase("pt-BR") === nomeNorm,
                );
                edicao.dataNascimentoHistorico = compradorHist?.dataNascimento;
              } catch (_) {}
            } else if (campo === "vendedor.nome") {
              if (!resposta.trim() || textoPareceLixoOLX(resposta.trim())) {
                edicao.campoMenuEmEdicao = campo;
                return enviar("❌ Nome do vendedor inválido. Digite novamente:");
              }
              dataVendas[produtoIndex].vendedor = dataVendas[produtoIndex].vendedor || {};
              dataVendas[produtoIndex].vendedor.nome = resposta.trim();
            } else if (campo === "vendedor.localizacao") {
              if (!resposta.trim() || textoPareceLixoOLX(resposta.trim())) {
                edicao.campoMenuEmEdicao = campo;
                return enviar("❌ Localização inválida. Digite novamente:");
              }
              dataVendas[produtoIndex].vendedor = dataVendas[produtoIndex].vendedor || {};
              dataVendas[produtoIndex].vendedor.localizacao = resposta.trim();
            } else {
              if (campo === "produto" && (!resposta.trim() || textoPareceLixoOLX(resposta.trim()) || resposta.trim().length < 3)) {
                edicao.campoMenuEmEdicao = campo;
                return enviar("❌ Nome do produto inválido. Digite novamente:");
              }
              dataVendas[produtoIndex][campo] = resposta.trim();
            }
            salvarDados();
          }

          // Voltar ao menu
          return enviarMenuEdicaoDados(produtoIndex, {
            modoRevisao: edicao.modoRevisao,
          });
        }

        // Usuário escolheu uma opção do menu
        const opcao = resposta.trim();
        const mapaCampos = {
          "1": { campo: "produto",               pergunta: "📦 Digite o novo *nome do produto*:" },
          "2": { campo: "valor",                  pergunta: "💰 Digite o novo *valor* (ex: 150 ou 1.500,00):" },
          "3": { campo: "vendedor.nome",          pergunta: "👤 Digite o novo *nome do vendedor*:" },
          "4": { campo: "vendedor.localizacao",   pergunta: "📍 Digite a nova *localização*:" },
          "5": { campo: "comprador",              pergunta: "👥 Digite o novo *nome do comprador*:" },
          "6": { campo: "email",                  pergunta: "📧 Digite o novo *e-mail de envio*:" },
        };

        if (opcao === "0") {
          const modoRevisaoAtual = edicao.modoRevisao || "anuncio_salvo";

          // Primeiro: validar sempre os dados do anúncio (produto, valor, vendedor e localização)
          if (produtoIndex !== -1) {
            const p = dataVendas[produtoIndex];
            const problemasAnuncio = validarCamposAnuncio(p);
            if (problemasAnuncio.length > 0) {
              const primeiro = problemasAnuncio[0];
              edicao.campoMenuEmEdicao = primeiro.campo;
              return enviar(
                `⚠️ *Não é possível continuar com dados errados ou vazios!*\n${primeiro.resumo}\n\n${primeiro.pergunta}`,
              );
            }

            // Se for nova extração e ainda não tiver comprador/e-mail, seguir para perguntá-los
            const temComprador = Boolean(p.comprador && String(p.comprador).trim());
            const temEmail = Boolean(p.email && emailValido(String(p.email).trim()));

            if (modoRevisaoAtual === "novo_extracao" && (!temComprador || !temEmail)) {
              delete edicao.aguardandoMenuEdicaoDados;
              delete edicao.modoRevisao;
              salvarDados();

              const indiceComprador = edicao.campos.indexOf("comprador");
              const indiceEmail = edicao.campos.indexOf("email");
              if (!temComprador && indiceComprador !== -1) {
                edicao.etapaAtual = indiceComprador;
                return perguntarComprador(edicao);
              }
              if (!temEmail && indiceEmail !== -1) {
                edicao.etapaAtual = indiceEmail;
                return enviar(edicao.perguntas.email);
              }
            }

            // Fluxo completo / anúncio salvo: exigir comprador e e-mail válidos
            if (!temComprador) {
              edicao.campoMenuEmEdicao = "comprador";
              return enviar(
                "⚠️ Falta informar o *nome do comprador*!\n\n👥 Digite o *nome do comprador*:",
              );
            }
            if (!temEmail) {
              edicao.campoMenuEmEdicao = "email";
              return enviar(
                "⚠️ Falta informar o *e-mail de envio*!\n\n📧 Digite o *e-mail de envio*:",
              );
            }
          }

          // Confirmar — sair do menu e prosseguir normalmente
          delete edicao.aguardandoMenuEdicaoDados;
          delete edicao.modoRevisao;

          // Salvar contato atualizado no cache
          if (produtoIndex !== -1) {
            const p = dataVendas[produtoIndex];
            if (normalizarUrlAnuncio(p.linkProduto)) {
              try {
                salvarContatoAnuncio(userId, p.linkProduto, p.comprador, p.email);
              } catch (_) {}
            }
          }

          // Pular todos os campos já preenchidos e ir direto ao fluxo de e-mail
          const indiceEmail = edicao.campos.indexOf("email");
          if (indiceEmail !== -1) {
            edicao.etapaAtual = indiceEmail + 1;
          }

          if (edicao.etapaAtual >= edicao.campos.length) {
            if (!salvarDados()) {
              await enviar(`⚠️ Produto cadastrado, mas houve um problema ao salvar.`);
            }
            delete global.produtosEmEdicao[userId];
            return iniciarFluxoEnvioEmail(edicao, produtoIndex, null);
          }

          const proximoCampo = edicao.campos[edicao.etapaAtual];
          if (proximoCampo === "comprador") return perguntarComprador(edicao);
          return enviar(edicao.perguntas[proximoCampo]);
        }

        if (mapaCampos[opcao]) {
          edicao.campoMenuEmEdicao = mapaCampos[opcao].campo;
          return enviar(mapaCampos[opcao].pergunta);
        }

        // Opção inválida — reexibir menu
        return enviarMenuEdicaoDados(produtoIndex);
      }

      const campoAtual = edicao.campos[edicao.etapaAtual];
      const produtoIndex = dataVendas.findIndex(
        (p) => p.codigo === edicao.codigo,
      );

      if (produtoIndex === -1) {
        enviar("❌ Erro: Produto não encontrado!");
        delete global.produtosEmEdicao[userId];
        return;
      }

      if (campoAtual === "comprador" && edicao.etapaComprador === "selecao") {
        const escolha = resposta.trim();
        const opcoes = edicao.opcoesComprador;
        if (!/^\d+$/.test(escolha) || Number(escolha) > opcoes.length) {
          return enviar(
            formatarListaCompradores(
              opcoes,
              "Opção inválida, escolha um número da lista ou 0 para novo comprador.\n\n",
            ),
          );
        }

        if (escolha === "0") {
          edicao.etapaComprador = "nome";
          return enviar(edicao.perguntas.comprador);
        }

        const comprador = opcoes[Number(escolha) - 1];
        let atualizado;
        try {
          atualizado = salvarComprador(
            userId,
            comprador.nome,
            comprador.dataNascimento,
          );
        } catch (error) {
          console.error("Erro ao atualizar histórico do comprador:", error);
          return enviar("❌ Não foi possível atualizar o histórico de compradores. Tente novamente.");
        }
        edicao.dataNascimentoHistorico = atualizado.dataNascimento;
        edicao.etapaComprador = "selecionado";
        resposta = atualizado.nome;
      } else if (campoAtual === "comprador" && edicao.etapaComprador === "nome") {
        resposta = formatarNome(resposta);
        if (!resposta) {
          return enviar(edicao.perguntas.comprador);
        }
        edicao.etapaComprador = "novo";
      }

      // Caso especial: processamento do link do produto
      const linkInformado = resposta
        .trim()
        .replace(/^\/+(?=https?:\/\/)/i, "");
      if (
        campoAtual === "linkProduto" &&
        linkInformado.startsWith("https://")
      ) {
        dataVendas[produtoIndex].linkProduto = linkInformado;

        try {
          const anuncioSalvo = localizarDadosAnuncioSalvos(
            linkInformado,
            edicao.codigo,
          );
          let resultado;

          if (anuncioSalvo) {
            let contatoSalvo = null;
            try {
              contatoSalvo = lerContatoAnuncioSalvo(userId, linkInformado);
            } catch (error) {
              console.error(
                "Erro ao carregar comprador e e-mail salvos para o anúncio:",
                error,
              );
              await enviar(
                "⚠️ Não consegui carregar os contatos salvos; vou solicitá-los novamente.",
              );
            }

            const precoSalvo = Number(anuncioSalvo.valor);
            resultado = {
              sucesso: true,
              dados: {
                titulo: anuncioSalvo.produto || "Não encontrado",
                preco:
                  Number.isFinite(precoSalvo) && precoSalvo > 0
                    ? precoSalvo
                    : "Não encontrado",
                nomeDono: anuncioSalvo.vendedor?.nome || "Não encontrado",
                localizacao:
                  anuncioSalvo.vendedor?.localizacao || "Não encontrado",
                imagens: Array.isArray(anuncioSalvo.imagem)
                  ? anuncioSalvo.imagem
                  : [],
              },
            };

            if (contatoSalvo?.comprador) {
              dataVendas[produtoIndex].comprador = contatoSalvo.comprador;
              try {
                const nomeNorm2 = formatarNome(contatoSalvo.comprador).toLocaleLowerCase("pt-BR");
                const compradorHist2 = listarCompradores(userId).find(
                  (c) => formatarNome(c.nome).toLocaleLowerCase("pt-BR") === nomeNorm2,
                );
                edicao.dataNascimentoHistorico = compradorHist2?.dataNascimento;
              } catch (_) {}
            }

            if (contatoSalvo?.email) {
              dataVendas[produtoIndex].email = contatoSalvo.email;
              edicao.emailReutilizado = true;
            }

            // Preencher dados do produto salvo no registro atual
            if (valorExtraidoValido(resultado.dados.titulo)) {
              dataVendas[produtoIndex].produto = resultado.dados.titulo;
            }
            const precoConvertido = converterPrecoExtraido(resultado.dados.preco);
            if (Number.isFinite(precoConvertido) && precoConvertido > 0) {
              dataVendas[produtoIndex].valor = precoConvertido;
            }
            if (valorExtraidoValido(resultado.dados.nomeDono)) {
              dataVendas[produtoIndex].vendedor = dataVendas[produtoIndex].vendedor || {};
              dataVendas[produtoIndex].vendedor.nome = resultado.dados.nomeDono;
            }
            if (valorExtraidoValido(resultado.dados.localizacao)) {
              dataVendas[produtoIndex].vendedor = dataVendas[produtoIndex].vendedor || {};
              dataVendas[produtoIndex].vendedor.localizacao = resultado.dados.localizacao;
            }
            if (resultado.dados.imagens && resultado.dados.imagens.length > 0) {
              dataVendas[produtoIndex].imagem = resultado.dados.imagens.filter(
                (img) => img.startsWith("https://img.olx.com.br/"),
              );
            }
            dataVendas[produtoIndex].plataforma = "OLX";
            salvarDados();

            await enviar("✅ Já tenho os dados desse anúncio salvos. Revise abaixo:");
            await enviarMenuEdicaoDados(produtoIndex);
            return;
          } else {
            await enviar("⏳ Extraindo dados do produto... Aguarde um momento.");
            resultado = await extrairDadosProduto(linkInformado);
          }

          if (!resultado.sucesso || !resultado.dados) {
            adicionarCamposAusentes(edicao, [
              "vendedor.nome",
              "vendedor.localizacao",
            ]);
            await enviar(
              "⚠️ Não foi possível extrair os dados do anúncio. " +
                "Vamos preencher manualmente.",
            );
          } else {
            // Armazenar dados extraídos
            edicao.dadosExtraidos = resultado.dados;
            const alertasExtras = [];

            // Validar e preencher cada campo — nunca salvar texto suspeito/consentimento
            const tituloBruto =
              typeof resultado.dados.titulo === "string"
                ? resultado.dados.titulo.trim()
                : "";
            if (valorExtraidoValido(tituloBruto) && tituloBruto.length >= 3) {
              dataVendas[produtoIndex].produto = tituloBruto;
            } else {
              dataVendas[produtoIndex].produto = "";
              if (tituloBruto && textoPareceLixoOLX(tituloBruto)) {
                alertasExtras.push(
                  `• Título ignorado por parecer aviso da OLX: "${tituloBruto.slice(0, 80)}"`,
                );
              }
            }

            const precoExtraido = converterPrecoExtraido(
              resultado.dados.preco,
            );
            if (Number.isFinite(precoExtraido) && precoExtraido > 0) {
              dataVendas[produtoIndex].valor = precoExtraido;
            } else {
              dataVendas[produtoIndex].valor = 0;
            }

            // Processar todas as imagens
            if (resultado.dados.imagens && resultado.dados.imagens.length > 0) {
              dataVendas[produtoIndex].imagem = resultado.dados.imagens.filter(
                (img) => img.startsWith("https://img.olx.com.br/"),
              );
            }

            const nomeDonoBruto =
              typeof resultado.dados.nomeDono === "string"
                ? resultado.dados.nomeDono.trim()
                : "";
            if (
              valorExtraidoValido(nomeDonoBruto) &&
              nomeDonoBruto.length >= 2 &&
              !/sobre o anunciante|conta verificada|ver perfil/i.test(nomeDonoBruto)
            ) {
              dataVendas[produtoIndex].vendedor =
                dataVendas[produtoIndex].vendedor || {};
              dataVendas[produtoIndex].vendedor.nome = nomeDonoBruto;
            } else {
              dataVendas[produtoIndex].vendedor =
                dataVendas[produtoIndex].vendedor || {};
              dataVendas[produtoIndex].vendedor.nome = "";
            }

            const localizacaoBruta =
              typeof resultado.dados.localizacao === "string"
                ? resultado.dados.localizacao.trim()
                : "";
            if (
              valorExtraidoValido(localizacaoBruta) &&
              localizacaoBruta.length >= 4
            ) {
              dataVendas[produtoIndex].vendedor =
                dataVendas[produtoIndex].vendedor || {};
              dataVendas[produtoIndex].vendedor.localizacao = localizacaoBruta;
            } else {
              dataVendas[produtoIndex].vendedor =
                dataVendas[produtoIndex].vendedor || {};
              dataVendas[produtoIndex].vendedor.localizacao = "";
            }

            dataVendas[produtoIndex].plataforma = "OLX";
            salvarDados();

            await enviarMenuEdicaoDados(produtoIndex, {
              modoRevisao: "novo_extracao",
              alertasExtras,
            });
            return;
          }
        } catch (error) {
          console.error("Erro ao processar link:", error);
          adicionarCamposAusentes(edicao, [
            "vendedor.nome",
            "vendedor.localizacao",
          ]);
          enviar(
            "⚠️ Erro ao processar o link. Continuaremos com o preenchimento manual.",
          );
        }
        // Salvar após extrair dados do produto
        salvarDados();
      }
      // Processamento para o campo de imagem
      else if (campoAtual === "imagem") {
        // Se o usuário inserir uma URL de imagem manualmente
        if (resposta.trim()) {
          // Verificar se o campo imagem já é um array
          if (!Array.isArray(dataVendas[produtoIndex].imagem)) {
            dataVendas[produtoIndex].imagem = [];
          }

          // Adicionar a nova imagem ao array
          dataVendas[produtoIndex].imagem.push(resposta.trim());
          enviar(`✅ Imagem adicionada ao produto!`);
        }
        // Salvar após cada campo atualizado
        salvarDados();
      }
      // Processamento especial para o campo de email
      else if (campoAtual === "email") {
        const email = resposta.trim();

        // Validar email
        if (!emailValido(email)) {
          return await enviar("❌ Email inválido! Tente novamente:\n\n📧 Digite o *email de envio* (válido):");
        }

        // Salvar email no produto
        dataVendas[produtoIndex].email = email;
        salvarDados();

        if (normalizarUrlAnuncio(dataVendas[produtoIndex].linkProduto)) {
          try {
            if (
              !salvarContatoAnuncio(
                userId,
                dataVendas[produtoIndex].linkProduto,
                dataVendas[produtoIndex].comprador,
                email,
              )
            ) {
              await enviar(
                "⚠️ Não consegui salvar comprador e e-mail para reutilização futura.",
              );
            }
          } catch (error) {
            console.error(
              "Erro ao salvar comprador e e-mail do anúncio:",
              error,
            );
            await enviar(
              "⚠️ Cadastro salvo, mas não consegui guardar comprador e e-mail para reutilização futura.",
            );
          }
        }

        // Deletar a mensagem do email para todo
        try {
          console.log("🗑️ Tentando deletar mensagem...");
          console.log("Chave da mensagem:", JSON.stringify(mek.key));

          // Verificar se o bot é admin do grupo
          const groupMetadata = await conn.groupMetadata(from);
          const botId = (conn.user.lid && conn.user.lid.split(':')[0] + '@lid') || (conn.user.id.split(':')[0] + '@s.whatsapp.net');
          console.log("Bot ID:", botId);
          console.log("Conn user ID:", conn.user.id);
          console.log("Conn user LID:", conn.user.lid);
          console.log("Participants:", groupMetadata.participants.map(p => ({ id: p.id, admin: p.admin })));
          const isBotAdmin = groupMetadata.participants.some(p => p.id === botId && p.admin);

          if (!isBotAdmin) {
            console.log("⚠️ Bot não é admin do grupo, não pode deletar mensagens de outros usuários");
            console.log("📝 Seguindo o fluxo sem deletar a mensagem do email");
          } else {
            // Usar o método correto para deletar mensagem para todos
            await conn.sendMessage(from, {
              delete: {
                remoteJid: from,
                fromMe: false,
                id: mek.key.id,
                participant: mek.key.participant
              }
            });

            console.log("✓ Mensagem deletada com sucesso para todos");
          }
        } catch (error) {
          console.error("❌ Erro ao deletar mensagem:", error.message);
          console.error("Stack:", error.stack);
        }

        return iniciarFluxoEnvioEmail(edicao, produtoIndex, mek.key);
      }
      // Processamento normal para outros campos
      else if (campoAtual !== "linkProduto") {
        // Converter valor para número quando necessário
        let valorProcessado = resposta;
        if (
          campoAtual === "valor" ||
          campoAtual === "vendedor.avaliacao" ||
          campoAtual === "vendedor.produtosVendidos"
        ) {
          valorProcessado = Number(resposta);
        }

        // Salvar resposta
        setNestedValue(dataVendas[produtoIndex], campoAtual, valorProcessado);
        // Salvar após cada campo atualizado
        salvarDados();
      }

      // Avançar para próxima etapa
      edicao.etapaAtual++;

      // Verificar se deve pular campos já preenchidos pelo link
      const camposPreenchidos = [];

      while (edicao.etapaAtual < edicao.campos.length) {
        const campoAtual = edicao.campos[edicao.etapaAtual];
        let campoPreenchido = false;

        // Verificação detalhada para cada campo se já está preenchido com valor válido
        if (
          campoAtual === "produto" &&
          dataVendas[produtoIndex].produto &&
          dataVendas[produtoIndex].produto.trim() !== ""
        ) {
          campoPreenchido = true;
          // Não adicionamos aqui pois já foi adicionado durante o processamento do link
        } else if (
          campoAtual === "valor" &&
          dataVendas[produtoIndex].valor > 0
        ) {
          campoPreenchido = true;
          // Não adicionamos aqui pois já foi adicionado durante o processamento do link
        } else if (
          campoAtual === "comprador" &&
          dataVendas[produtoIndex].comprador &&
          dataVendas[produtoIndex].comprador.trim() !== ""
        ) {
          campoPreenchido = true;
          camposPreenchidos.push(`✅ Campo comprador já está preenchido.`);
        } else if (
          campoAtual === "email" &&
          dataVendas[produtoIndex].email &&
          dataVendas[produtoIndex].email.trim() !== ""
        ) {
          campoPreenchido = true;
          camposPreenchidos.push(`✅ Campo email já está preenchido.`);
        } else if (
          campoAtual === "vendedor.nome" &&
          dataVendas[produtoIndex].vendedor &&
          dataVendas[produtoIndex].vendedor.nome &&
          dataVendas[produtoIndex].vendedor.nome.trim() !== ""
        ) {
          campoPreenchido = true;
          camposPreenchidos.push(`✅ Campo vendedor.nome já está preenchido.`);
        } else if (
          campoAtual === "vendedor.localizacao" &&
          dataVendas[produtoIndex].vendedor &&
          dataVendas[produtoIndex].vendedor.localizacao &&
          dataVendas[produtoIndex].vendedor.localizacao.trim() !== ""
        ) {
          campoPreenchido = true;
          camposPreenchidos.push(
            `✅ Campo vendedor.localizacao já está preenchido.`,
          );
        } else if (
          campoAtual === "vendedor.avaliacao" &&
          dataVendas[produtoIndex].vendedor &&
          dataVendas[produtoIndex].vendedor.avaliacao > 0
        ) {
          campoPreenchido = true;
          camposPreenchidos.push(
            `✅ Campo vendedor.avaliacao já está preenchido.`,
          );
        } else if (
          campoAtual === "vendedor.produtosVendidos" &&
          dataVendas[produtoIndex].vendedor &&
          dataVendas[produtoIndex].vendedor.produtosVendidos > 0
        ) {
          campoPreenchido = true;
          camposPreenchidos.push(
            `✅ Campo vendedor.produtosVendidos já está preenchido.`,
          );
        } else if (
          campoAtual === "imagem" &&
          Array.isArray(dataVendas[produtoIndex].imagem) &&
          dataVendas[produtoIndex].imagem.length > 0
        ) {
          campoPreenchido = true;
          camposPreenchidos.push(
            `✅ Campo imagem já está preenchido com ${dataVendas[produtoIndex].imagem.length} imagem(ns).`,
          );
        } else if (campoAtual === "linkProduto") {
          // Para o link do produto, sempre considere como "preenchido" se já foi processado
          // mesmo que esteja vazio, pois é opcional
          if (edicao.etapaAtual > 0) {
            campoPreenchido = true;
          }
        }

        if (campoPreenchido) {
          console.log(`Campo ${campoAtual} já preenchido, pulando...`);
          edicao.etapaAtual++;
        } else {
          break; // Encontrou um campo não preenchido, sai do loop
        }
      }

      // Se tiver campos preenchidos, mostra em uma única mensagem
      if (camposPreenchidos.length > 0) {
        await enviar(
          `TODOS OS DADOS PREENCHIDOS JUNTOS\n\n${camposPreenchidos.join("\n")}`,
        );
      }

      // Verificar se terminou
      if (edicao.etapaAtual >= edicao.campos.length) {
        // Salvar dados finais antes de concluir
        if (salvarDados()) {
          // enviar(
          //   `✅ Produto cadastrado com sucesso!\n\nCódigo: ${edicao.codigo}\n\n*LINK:* https://liberacaodevendasolx.site/pag/?id=${edicao.codigo}`,
          // );
        } else {
          enviar(
            `⚠️ Produto cadastrado, mas houve um problema ao salvar os dados permanentemente. Código: ${edicao.codigo}`,
          );
        }
        delete global.produtosEmEdicao[userId];
        if (edicao.emailReutilizado) {
          return iniciarFluxoEnvioEmail(edicao, produtoIndex, null);
        }
      } else {
        // Próxima pergunta
        const proximoCampo = edicao.campos[edicao.etapaAtual];
        const proximaPergunta = edicao.perguntas[proximoCampo];
        if (proximoCampo === "comprador") {
          await perguntarComprador(edicao);
        } else {
          await enviar(proximaPergunta);
        }
      }
    };

     // Função para gerar HTML do email de VALOR LIBERADO
    // Função para escapar HTML e prevenir XSS
    const escapeHtml = (str) => {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    };

    // Função para gerar HTML do email de PAGAMENTO APROVADO
const formatarMoedaBR = (valor) => {
        if (valor === null || valor === undefined || valor === '') return 'R$ 0,00';

        let numero;
        if (typeof valor === 'number') {
            numero = valor;
        } else {
            let limpo = String(valor)
                .trim()
                .replace(/R\$/gi, '')
                .replace(/\s+/g, '');

            if (!limpo) return 'R$ 0,00';

            const temVirgula = limpo.includes(',');
            const temPonto = limpo.includes('.');

            if (temVirgula && temPonto) {
                limpo = limpo.replace(/\./g, '').replace(',', '.');
            } else if (temVirgula) {
                limpo = limpo.replace(',', '.');
            } else if (temPonto) {
                const partes = limpo.split('.');
                if (partes.length > 2) {
                    limpo = limpo.replace(/\./g, '');
                } else if (partes[1].length === 3 && partes[0].length <= 3) {
                    limpo = limpo.replace('.', '');
                }
            }

            numero = Number(limpo);
        }

        if (!Number.isFinite(numero)) return String(valor);

        return new Intl.NumberFormat('pt-BR', {
            style: 'currency',
            currency: 'BRL',
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        }).format(numero);
    };

    const gerarEmailPagamentoAprovado = (nomeComprador, emailComprador, nomeProduto, vendendor, valorProduto, codigoProduto) => {
        const valorFormatado = formatarMoedaBR(valorProduto);

        const urlCarteira = `${config.urlBase}/carteira.html?id=${encodeURIComponent(codigoProduto)}&codigo=${encodeURIComponent(codigoProduto)}&valor=${encodeURIComponent(valorFormatado)}&produto=${encodeURIComponent(nomeProduto)}`;
        const urlEscapada = escapeHtml(urlCarteira);

        const urlDadosBancarios = `${config.urlBase}/dados-bancarios.html?id=${encodeURIComponent(codigoProduto)}`;
        const urlDadosEscapada = escapeHtml(urlDadosBancarios);

        return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Confirmação de Venda OLX Pay</title>
</head>
<body style="margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; background-color: #f5f7fa; color: #313131; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%;">
    <div style="background-color: #f5f7fa; padding: 10px;">
        <table width="100%" align="center" border="0" cellpadding="0" cellspacing="0" style="background-color: #ffffff; width: 100%; max-width: 640px; margin: 0 auto; border-collapse: collapse; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
            <tbody>
                <tr>
                    <td style="padding: 20px 18px; border-bottom: 1px solid #e9ecef; background-color: #f5f7fa;">
                        <table width="100%" border="0" cellpadding="0" cellspacing="0">
                            <tr>
                                <td width="65%" align="left" style="vertical-align: middle;">
                                    <div style="display: inline-block; padding: 4px 12px; border-radius: 4px; font-weight: bold; font-size: 13px; background-color: #ff6b00; color: #ffffff;">VENDEDOR</div>
                                    <p style="margin: 10px 0 0; font-size: 13px; color: #6c757d; line-height: 1.4;">Sua transação segura e confiável<br>
                                    <span style="font-weight: 500; color: #495057;">Data: <strong>${new Date().toLocaleDateString("pt-BR")}</strong></span></p>
                                </td>
                                <td width="35%" align="right" style="vertical-align: middle;">
                                    <img src="https://s3.amazonaws.com/mailmkt.pmweb/omc/olx/2022/01/olx-onboarding-seguranca/img/bnn_principal.png?text=OLX+PAY" alt="OLX PAY Sistema de Pagamentos" width="125" style="display: block; max-width: 100%; height: auto;">
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>

                <tr>
                    <td style="padding: 25px 18px; text-align: center; border-bottom: 3px solid #dee2e6; background-color: #f1f3f5;">
                        <div style="border-radius: 50%; width: 56px; height: 56px; margin: 0 auto 16px; background-color: #002f34; color: #ffffff; line-height: 56px; font-size: 26px; font-weight: bold;">✓</div>
                        <h2 style="margin: 0 0 8px; font-size: 22px; color: #002f34; font-weight: bold; line-height: 1.3;">PAGAMENTO APROVADO</h2>
                        <p style="margin: 0 0 5px; font-size: 15px; line-height: 1.5; color: #495057;">Olá ${vendendor}, sua venda foi <strong style="color: #495057;">aprovada com sucesso!</strong></p>
                        <div style="display: inline-block; padding: 10px 16px; border-radius: 6px; border: 1px solid #e3e6e9; margin-top: 14px; background-color: #ffffff; max-width: 100%; box-sizing: border-box; word-break: break-word;">
                            <p style="margin: 0; font-size: 15px; font-weight: bold; color: #002f34;">📦 Produto: <span style="color: #ff6b00;">${nomeProduto}</span></p>
                        </div>
                    </td>
                </tr>

                <tr>
                    <td style="padding: 25px 18px;">
                        <table width="100%" border="0" cellpadding="15" style="background-color: #fff8e1; border-left: 4px solid #ff6b00; border-radius: 4px; margin-bottom: 25px;">
                            <tr>
                                <td>
                                    <h3 style="margin: 0 0 8px; font-size: 16px; color: #002f34; font-weight: bold;">⚠️ Informação Importante</h3>
                                    <p style="margin: 0; font-size: 14px; line-height: 1.5; color: #495057;">Você tem <strong>até 2 horas</strong> para enviar o produto no endereço indicado. Seu produto está assegurado com a <strong>Garantia OLX</strong> contra perda, dano ou extravio.</p>
                                </td>
                            </tr>
                        </table>

                        <h3 style="border-bottom: 2px solid #e3e6e9; padding-bottom: 10px; margin: 0 0 18px; color: #002f34; font-size: 18px; font-weight: bold;">Detalhes do Pagamento</h3>
                        <table width="100%" border="0" cellpadding="12" style="border-collapse: collapse; border: 1px solid #e3e6e9; margin-bottom: 18px; font-size: 14px;">
                            <tr style="background-color: #f8f9fa;">
                                <td style="color: #6c757d; border: 1px solid #e3e6e9;"><strong>Custo de envio</strong></td>
                                <td align="right" style="color: #198754; font-weight: bold; border: 1px solid #e3e6e9;">✓ Pago</td>
                            </tr>
                            <tr>
                                <td style="color: #6c757d; border: 1px solid #e3e6e9;"><strong>Tarifa OLX</strong></td>
                                <td align="right" style="color: #198754; font-weight: bold; border: 1px solid #e3e6e9;">✓ Pago</td>
                            </tr>
                            <tr style="background-color: #f8f9fa;">
                                <td style="color: #6c757d; border: 1px solid #e3e6e9;"><strong>Valor do produto</strong></td>
                                <td align="right" style="color: #002f34; font-weight: bold; font-size: 17px; border: 1px solid #e3e6e9;">${valorFormatado}</td>
                            </tr>
                        </table>

                        <!-- Botão Roxo: Acessar Carteira (Otimizado para Mobile) -->
                        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin: 18px 0 28px;">
                            <tr>
                                <td align="center">
                                    <table border="0" cellspacing="0" cellpadding="0" style="width: 100%; max-width: 320px;">
                                        <tr>
                                            <td align="center" bgcolor="#6f42c1" style="background-color: #6f42c1; border-radius: 6px;">
                                                <a href="${urlEscapada}" target="_blank" style="display: block; width: 100%; box-sizing: border-box; padding: 15px 24px; font-family: Arial, Helvetica, sans-serif; font-size: 15px; font-weight: bold; color: #ffffff; text-decoration: none; border-radius: 6px; letter-spacing: 0.4px; -webkit-tap-highlight-color: rgba(0,0,0,0.1);">ACESSAR CARTEIRA</a>
                                            </td>
                                        </tr>
                                    </table>
                                </td>
                            </tr>
                        </table>

                        <table width="100%" border="0" cellpadding="18" style="background-color: #f8f9fa; border: 1px solid #e3e6e9; border-radius: 6px; margin-bottom: 25px;">
                            <tr>
                                <td>
                                    <h4 style="margin: 0 0 12px; color: #002f34; font-size: 16px; font-weight: bold;">💳 Informações do Cartão</h4>
                                    <p style="font-size: 14px; margin: 0 0 8px;"><strong>Nº Cartão:</strong> 9877 **** **** 7669</p>
                                    <p style="font-size: 14px; margin: 0 0 12px;"><strong>Validade:</strong> 10/34 - CARTÃO VISA</p>
                                    <p style="font-size: 13px; color: #6c757d; margin: 0; line-height: 1.4;"><strong>Parceria OLX PAY + VISA:</strong> Esta parceria permite que compradores efetuem pagamentos PIX de forma segura dentro da plataforma OLX.</p>
                                </td>
                            </tr>
                        </table>

                        <table width="100%" border="0" cellpadding="18" style="background-color: #f8f9fa; border: 1px solid #e3e6e9; border-radius: 6px; margin-bottom: 25px;">
                            <tr>
                                <td>
                                    <h4 style="margin: 0 0 16px; color: #002f34; font-size: 17px; font-weight: bold;">Dados do Comprador(a)</h4>
                                    <table width="100%" border="0" cellpadding="0" cellspacing="0" style="font-size: 14px; line-height: 1.4;">
                                        <tr><td width="42%" style="color: #6c757d; padding-bottom: 10px;"><strong>Nome:</strong></td><td style="color: #002f34; font-weight: 600; font-size: 15px; padding-bottom: 10px;">${nomeComprador}</td></tr>
                                        <tr><td style="color: #6c757d; padding-bottom: 10px;"><strong>CPF:</strong></td><td style="color: #002f34; padding-bottom: 10px;">115.482.***-60</td></tr>
                                        <tr><td style="color: #6c757d; padding-bottom: 10px;"><strong>Data de Nasc.:</strong></td><td style="color: #002f34; padding-bottom: 10px;">13/05/1993</td></tr>
                                        <tr><td style="color: #6c757d; padding-bottom: 4px;"><strong>Forma de envio:</strong></td><td style="padding-bottom: 4px;"><div style="display: inline-block; padding: 6px 14px; border-radius: 4px; font-weight: bold; font-size: 13px; background-color: #ff6b00; color: #ffffff;">UBER ENTREGAS</div></td></tr>
                                    </table>
                                </td>
                            </tr>
                        </table>

                        <table width="100%" border="0" cellpadding="18" style="border: 2px solid #ffc107; border-radius: 6px; background-color: #fff3cd; margin-bottom: 25px; text-align: center;">
                            <tr>
                                <td>
                                    <h3 style="margin: 0 0 12px; font-size: 17px; color: #002f34; font-weight: bold;">🚨 ATENÇÃO, Coloque o anúncio como vendido.</h3>
                                    <p style="font-size: 14px; line-height: 1.5; color: #495057; margin-bottom: 18px;">Não responda este e-mail. Use o botão abaixo para informar seus dados bancários em nossa página segura!</p>
                                    
                                    <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin: 16px 0;">
                                        <tr>
                                            <td align="center">
                                                <table border="0" cellspacing="0" cellpadding="0" style="width: 100%; max-width: 320px;">
                                                    <tr>
                                                        <td align="center" bgcolor="#002f34" style="background-color: #002f34; border-radius: 4px;">
                                                            <a href="${urlDadosEscapada}" target="_blank" style="display: block; width: 100%; box-sizing: border-box; padding: 15px 24px; font-family: Arial, Helvetica, sans-serif; font-size: 15px; font-weight: bold; color: #ffffff; text-decoration: none; border-radius: 4px;">>> Enviar dados bancários</a>
                                                        </td>
                                                    </tr>
                                                </table>
                                            </td>
                                        </tr>
                                    </table>

                                    <div style="border-top: 2px solid #e9ecef; margin: 18px 0;"></div>
                                    <h4 style="margin: 0 0 16px; font-size: 15px; color: #002f34; font-weight: bold;">Segue exemplo para cadastrar seus dados:</h4>
                                    <div style="background-color: #ffffff; border: 1px solid #e3e6e9; border-radius: 4px; padding: 16px; text-align: left; font-size: 13px; line-height: 1.4;">
                                        <p style="margin: 0 0 10px;"><strong style="color: #002f34;">Nome Completo:</strong> <span style="color: #6c757d; border-bottom: 1px dashed #adb5bd;">_______________________</span></p>
                                        <p style="margin: 0 0 10px;"><strong style="color: #002f34;">Data de Nascimento:</strong> <span style="color: #6c757d; border-bottom: 1px dashed #adb5bd;">___/___/____</span></p>
                                        <p style="margin: 0 0 10px;"><strong style="color: #002f34;">CPF:</strong> <span style="color: #6c757d; border-bottom: 1px dashed #adb5bd;">XXX.XXX.XXX-XX</span></p>
                                        <p style="margin: 0 0 10px;"><strong style="color: #002f34;">Banco:</strong> <span style="color: #6c757d; border-bottom: 1px dashed #adb5bd;">XXXX</span></p>
                                        <p style="margin: 0 0 10px;"><strong style="color: #002f34;">Agência:</strong> <span style="color: #6c757d; border-bottom: 1px dashed #adb5bd;">XXXX-X</span></p>
                                        <p style="margin: 0 0 10px;"><strong style="color: #002f34;">Conta:</strong> <span style="color: #6c757d; border-bottom: 1px dashed #adb5bd;">XXXX Dígito-X</span></p>
                                        <p style="margin: 0 0 10px;"><strong style="color: #002f34;">Chave Pix:</strong> <span style="color: #6c757d; border-bottom: 1px dashed #adb5bd;">_______________________</span></p>
                                        <p style="margin: 0;"><strong style="color: #002f34;">Endereço Completo:</strong> <span style="color: #6c757d; border-bottom: 1px dashed #adb5bd;">_______________________</span></p>
                                    </div>
                                </td>
                            </tr>
                        </table>

                        <h3 style="border-bottom: 2px solid #e3e6e9; padding-bottom: 10px; margin: 0 0 18px; color: #002f34; font-size: 18px; font-weight: bold;">E agora, o que fazer?</h3>
                        <table width="100%" border="0" cellpadding="18" style="background-color: #f8f9fa; border-radius: 6px; margin-bottom: 20px;">
                            <tr>
                                <td>
                                    <h4 style="margin: 0 0 14px; font-size: 16px; color: #002f34; font-weight: bold;">Passo 1: Preparar o Envio</h4>
                                    <p style="font-size: 14px; line-height: 1.5; color: #495057; margin-bottom: 16px;"><strong>Pause ou exclua seu anúncio</strong> e aguarde o motorista da <strong>UBER Entregas</strong>. A viagem é paga pelo comprador.</p>
                                    <div style="text-align: center; margin: 15px 0;">
                                        <div style="display: inline-block; margin: 5px; padding: 10px 16px; border: 1px solid #e3e6e9; border-radius: 6px; background-color: #ffffff; text-align: center; font-size: 13px; color: #002f34;">
                                            <strong>UBER</strong><br><span style="font-size: 11px; color: #6c757d;">Entregas</span>
                                        </div>
                                        <div style="display: inline-block; margin: 5px; padding: 10px 16px; border: 1px solid #e3e6e9; border-radius: 6px; background-color: #ffffff; text-align: center; font-size: 13px; color: #002f34;">
                                            <strong>99</strong><br><span style="font-size: 11px; color: #6c757d;">Entregas</span>
                                        </div>
                                        <div style="display: inline-block; margin: 5px; padding: 10px 16px; border: 1px solid #e3e6e9; border-radius: 6px; background-color: #ffffff; text-align: center; font-size: 13px; color: #002f34;">
                                            <strong>Lalamove</strong>
                                        </div>
                                    </div>
                                </td>
                            </tr>
                        </table>

                        <table width="100%" border="0" cellpadding="18" style="background-color: #f8f9fa; border-left: 4px solid #002f34; border-radius: 6px; margin-bottom: 25px;">
                            <tr>
                                <td>
                                    <h4 style="margin: 0 0 12px; font-size: 16px; color: #002f34; font-weight: bold;">Segurança da Transação</h4>
                                    <p style="font-size: 14px; line-height: 1.5; color: #495057; margin-bottom: 12px;"><strong>1. Liberação do Pagamento:</strong> Por segurança, seu pagamento será liberado <strong>após a confirmação de entrega</strong> pelo motorista. O valor está guardado em conta jurídica da OLX.</p>
                                    <p style="font-size: 14px; line-height: 1.5; color: #495057; margin-bottom: 12px;"><strong>2. Contato com o Comprador:</strong> Entre em contato para informar o envio. Você tem <strong>1 dia útil</strong> para confirmar o envio.</p>
                                    <p style="font-size: 14px; line-height: 1.5; color: #495057; margin: 0;"><strong>3. Recebimento do Valor:</strong> Após a entrega confirmada, use o botão do e-mail para informar seus dados bancários no site e receber via WhatsApp.</p>
                                </td>
                            </tr>
                        </table>

                        <div style="margin-top: 25px; text-align: center; padding: 18px; border: 1px solid #e3e6e9; border-radius: 4px; background-color: #ffffff;">
                            <h5 style="margin: 0 0 12px; font-size: 15px; color: #002f34; font-weight: bold;">Siga a OLX nas redes:</h5>
                            <a href="https://www.facebook.com/olxbrasil" target="_blank" style="text-decoration: none; display: inline-block; width: 38px; height: 38px; border-radius: 50%; background-color: #1877f2; color: #ffffff; font-weight: bold; font-size: 15px; line-height: 38px; margin: 0 6px;">f</a>
                            <a href="https://www.instagram.com/olxbrasil" target="_blank" style="text-decoration: none; display: inline-block; width: 38px; height: 38px; border-radius: 50%; background-color: #e4405f; color: #ffffff; font-weight: bold; font-size: 15px; line-height: 38px; margin: 0 6px;">ig</a>
                            <a href="https://twitter.com/olxbrasil" target="_blank" style="text-decoration: none; display: inline-block; width: 38px; height: 38px; border-radius: 50%; background-color: #1da1f2; color: #ffffff; font-weight: bold; font-size: 15px; line-height: 38px; margin: 0 6px;">X</a>
                            <a href="https://www.youtube.com/user/olxbrasil" target="_blank" style="text-decoration: none; display: inline-block; width: 38px; height: 38px; border-radius: 50%; background-color: #ff0000; color: #ffffff; font-weight: bold; font-size: 15px; line-height: 38px; margin: 0 6px;">▶</a>
                        </div>
                    </td>
                </tr>

                <tr>
                    <td style="padding: 28px 18px; text-align: center; background-color: #002f34; color: #ffffff;">
                        <h4 style="margin: 0 0 16px; font-size: 16px; font-weight: bold; color: #ffffff;">Precisa de Ajuda?</h4>
                        <div style="margin-bottom: 18px;">
                            <a href="https://ajuda.olx.com.br" target="_blank" style="display: inline-block; padding: 11px 20px; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; background-color: rgba(255,255,255,0.1); text-decoration: none; color: #ffffff; font-size: 13px; margin: 4px;">Central de Ajuda</a>
                            <a href="https://olx.com.br/chat" target="_blank" style="display: inline-block; padding: 11px 20px; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; background-color: rgba(255,255,255,0.1); text-decoration: none; color: #ffffff; font-size: 13px; margin: 4px;">Chat OLX</a>
                        </div>
                        <div style="border-top: 1px solid rgba(255,255,255,0.1); padding-top: 20px; font-size: 12px; line-height: 1.5; color: #a7b0b2;">
                            <p style="margin: 0 0 5px;">Esta é uma mensagem automática do sistema OLX PAY. Não responda este e-mail diretamente.</p>
                            <p style="margin: 12px 0 0; font-size: 11px; color: #889799;">© 2024 OLX Brasil. Todos os direitos reservados.<br>Este e-mail foi gerado automaticamente pelo sistema de pagamentos OLX PAY.</p>
                        </div>
                    </td>
                </tr>
            </tbody>
        </table>
    </div>
</body>
</html>`;
    };

    // Função para gerar HTML do email de TAXA SITE
    const gerarEmailTaxaSite = (nomeComprador, nomeProduto, linkProduto, valorTaxa = null) => {
      const valorTaxaHtml = valorTaxa != null ? `<p style="font-size: 15px; color: #333;">O valor da taxa é <strong>R$ ${valorTaxa.toFixed(2).replace('.', ',')}</strong>.</p>` : '';

      return `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 10px; background-color: #ffffff;">
  <div style="text-align: center; margin-bottom: 20px;">
    <img src="https://upload.wikimedia.org/wikipedia/commons/e/ec/Logo_OLX_-_OK.png" alt="OLX Logo" style="height: 50px;" />
  </div>

  <h2 style="color: #7c00ff; font-size: 20px;">📨 Pagamento confirmado com sucesso</h2>

  <p style="font-size: 15px; color: #333;">Olá,</p>

  <p style="font-size: 15px; color: #333;">
    O pagamento referente ao seu anúncio <strong>"${nomeProduto}"</strong> foi <strong>confirmado com sucesso</strong> em nossa plataforma.
  </p>

  <p style="font-size: 15px; color: #333;">
    O comprador <strong>${nomeComprador}</strong> está pronto para realizar a <strong>retirada no local</strong>, conforme combinado.
  </p>

  ${valorTaxaHtml}

  <div style="background-color: #f6f6f6; padding: 15px; border-radius: 8px; margin: 20px 0;">
    <p style="font-size: 14px; color: #555; margin: 0;">
      🔒 Esta transação está protegida pela <strong>OLX Pay</strong>. O valor será liberado automaticamente assim que a retirada for confirmada pelo sistema.
    </p>
  </div>

  <div style="text-align: center; margin: 30px 0;">
    <a href="${linkProduto}"
       style="background-color: #7c00ff; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-size: 15px;">
       Ver detalhes da venda
    </a>
  </div>

  <p style="font-size: 14px; color: #333;">
    Em caso de dúvidas, acesse a <a href="https://ajuda.olx.com.br" style="color: #7c00ff; text-decoration: none;">Central de Ajuda</a> da OLX.
  </p>

  <p style="font-size: 14px; color: #555; margin-top: 30px;">
    Atenciosamente,<br>
    <strong>Equipe OLX Pay</strong>
  </p>
</div>`;
    };

    // Função para gerar HTML do email de DADOS CADASTRADOS
    const gerarEmailDadosCadastrados = (nomeComprador, emailComprador, nomeProduto, codigoProduto, dataNascimento, vendendor) => {
      return `<!DOCTYPE html>
<html lang="pt-br">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Cadastro Confirmado - OLX PAY</title>
    <style>
        body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; margin: 0; padding: 0; background-color: #f0f2f5; }
        .container { width: 100%; max-width: 640px; margin: 20px auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.1); }
        .header { background-color: #f5f7fa; padding: 25px; border-bottom: 1px solid #e9ecef; display: flex; justify-content: space-between; align-items: center; }
        .badge-seller { background-color: #ff6b00; color: #ffffff; padding: 4px 12px; border-radius: 4px; font-weight: bold; font-size: 13px; display: inline-block; margin-top: 5px; }
        
        .hero { background-color: #e7f5ff; padding: 40px 25px; text-align: center; border-bottom: 4px solid #0d6efd; }
        .icon-circle { background-color: #0d6efd; width: 60px; height: 60px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 15px; color: white; font-size: 30px; }
        
        .content { padding: 35px 25px; }
        .alert-box { background-color: #fff8e1; border-left: 4px solid #ff6b00; padding: 15px 20px; border-radius: 4px; margin-bottom: 25px; }
        
        .step-card { background-color: #f8f9fa; border-radius: 8px; border-left: 4px solid #0d6efd; padding: 20px; margin-bottom: 20px; }
        .step-card h4 { margin: 0 0 10px 0; color: #002f34; display: flex; align-items: center; gap: 8px; font-size: 17px; }
        .step-card p { font-size: 15px; line-height: 1.5; color: #495057; margin: 0; }
        
        .buyer-info { border: 1px solid #e9ecef; border-radius: 8px; padding: 20px; background-color: #f8f9fa; margin-bottom: 25px; }
        .status-pill { background-color: #198754; color: white; padding: 6px 15px; border-radius: 4px; font-size: 13px; font-weight: bold; }

        .btn-primary { background-color: #0d6efd; color: #ffffff; text-decoration: none; padding: 16px 30px; border-radius: 6px; font-weight: bold; display: inline-block; margin: 20px 0; text-align: center; width: 80%; }
        
        .finance-footer { background-color: #f8f9fa; border-left: 4px solid #002f34; padding: 25px; margin-top: 30px; border-radius: 6px; }
        
        .footer { background-color: #002f34; color: #ffffff; padding: 40px 25px; text-align: center; }
        .footer-btn { border: 1px solid rgba(255,255,255,0.3); color: white; text-decoration: none; padding: 12px 25px; border-radius: 4px; margin: 5px; display: inline-block; font-size: 14px; background: rgba(255,255,255,0.1); }
        .copyright { color: #a7b0b2; font-size: 12px; margin-top: 30px; line-height: 1.5; }
    </style>
</head>
<body>

<div class="container">
    <table width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#f5f7fa; border-bottom:1px solid #e9ecef;">
        <tr>
            <td style="padding:25px;" valign="middle">
                <img src="https://upload.wikimedia.org/wikipedia/commons/e/ec/Logo_OLX_-_OK.png" alt="OLX" width="80"><br>
                <div style="background-color:#ff6b00; color:#ffffff; padding:4px 12px; border-radius:4px; font-weight:bold; font-size:13px; display:inline-block; margin-top:8px;">VENDEDOR</div>
                <p style="color:#6c757d; font-size:13px; margin:10px 0 0;">
                    Sua transação segura e confiável<br>
                    <span style="color:#495057;">Data: <strong>${new Date().toLocaleDateString('pt-BR')}</strong></span>
                </p>
            </td>
            <td style="padding:25px; background-color:#f5f7fa;" align="right" valign="middle" width="140">
                <img src="https://i.ibb.co/d0DD0X6x/Mascote-OLX-com-Dados-Cadastrados.png" alt="OLX PAY" width="130" style="display:block; background-color:#f5f7fa;">
            </td>
        </tr>
    </table>

    <div class="hero">
        <div class="icon-circle">📝</div>
        <h2 style="color:#002f34; margin:0 0 8px; font-size:24px; font-weight:bold;">CADASTRO CONFIRMADO</h2>
        <p style="color:#495057; font-size:16px; margin:0 0 5px;">
            Olá <strong>${vendendor}</strong>, seus dados foram <strong>cadastrados com sucesso!</strong>
        </p>
        <div style="margin-top:15px; color:#198754; font-size:18px; font-weight:bold;">
            ✅ Dados cadastrado com sucesso
        </div>
    </div>

    <div class="content">
        <div class="alert-box">
            <h3 style="margin:0 0 8px; font-size:16px; color:#002f34;">⚠️ Informação Importante</h3>
            <p style="margin:0; font-size:14px; line-height:1.5; color:#495057;">Seu cadastro foi validado pelo sistema OLX PAY. Agora siga as instruções abaixo para concluir o processo de venda.</p>
        </div>

        <h3 style="color:#002f34; font-size:18px; border-bottom:2px solid #e9ecef; padding-bottom:10px; margin-bottom:20px;">Próximas Etapas para Conclusão</h3>

        <div class="step-card">
            <h4>📸 Etapa 1: Documentação da Embalagem</h4>
            <p>Para dar continuidade ao processo, solicitamos que sejam realizados <strong>fotos e vídeos da embalagem do produto</strong>, comprovando que a mercadoria está devidamente preparada.</p>
            <p style="margin-top:10px;">Esse material deve ser encaminhado em anexo para a comprador(a) <strong style="color:#002f34">${nomeComprador}</strong>.</p>
        </div>

        <div class="step-card" style="border-left-color: #ff6b00;">
            <h4>🚛 Etapa 2: Dados de Coleta</h4>
            <p>Em seguida, enviaremos os dados de coleta.</p>
        </div>

        <div class="step-card" style="border-left-color: #198754;">
            <h4>🚀 Etapa 3: Registro da Entrega</h4>
            <p>No momento da entrega da mercadoria ao <strong>Uber ou 99Pop</strong>, é <strong style="color:#dc3545">obrigatório</strong> realizar fotos e vídeos da entrega, registrando o repasse do produto ao motorista.</p>
        </div>

        <div class="step-card" style="border-left-color: #6f42c1;">
            <h4>🔓 Etapa 4: Validação Final</h4>
            <p>Todo o material (embalagem e entrega) deve ser encaminhado à comprador(a) <strong style="color:#002f34">${nomeComprador}</strong>, para que possamos validar a operação e liberar o pagamento com maior agilidade, da conta jurídica da OLX para a conta informada ao nosso setor financeiro.</p>
        </div>

        <!-- <div class="buyer-info">
            <h4 style="margin:0 0 20px; font-size:18px; color:#002f34;">Comprador(a)</h4>
            <table width="100%">
                <tr>
                    <td width="30%" style="color:#6c757d; font-size:14px; padding-bottom:10px;"><strong>Nome:</strong></td>
                    <td style="color:#002f34; font-weight:600; font-size:15px; padding-bottom:10px;">${nomeComprador}</td>
                </tr>
                <tr>
                    <td style="color:#6c757d; font-size:14px;"><strong>Produto:</strong></td>
                    <td style="color:#002f34; font-weight:600; font-size:15px;">${nomeProduto}</td>
                </tr>
                <tr>
                    <td style="color:#6c757d; padding-bottom: 10px;"><strong>Data de Nasc.:</strong></td>
                    <td style="color:#002f34; padding-bottom: 10px;">${dataNascimento}</td>
                </tr>
                <tr>
                    <td style="color:#6c757d; font-size:14px;"><strong>Código:</strong></td>
                    <td style="color:#002f34; font-weight:600; font-size:15px;">${codigoProduto}</td>
                </tr>
                <tr>
                    <td style="color:#6c757d; font-size:14px;"><strong>Status:</strong></td>
                    <td><span class="status-pill">AGUARDANDO DOCUMENTAÇÃO</span></td>
                </tr>
            </table>
        </div> -->

        <!-- <div style="text-align: center;">
            <a href="https://olx.com.br/chat" class="btn-primary">ENVIAR DOCUMENTAÇÃO PARA O COMPRADOR</a>
        </div> -->

        <div class="finance-footer">
            <h4 style="margin:0 0 15px; font-size:17px; color:#002f34;">Informações do Financeiro</h4>
            <p style="font-size:14px; color:#495057; margin-bottom:10px;"><strong>Liberação do Pagamento:</strong> O pagamento será liberado após a validação de toda a documentação (embalagem e entrega).</p>
            <p style="font-size:14px; color:#495057; margin-bottom:10px;"><strong>Conta Jurídica:</strong> O valor está guardado em conta jurídica da OLX.</p>
            <p style="font-size:14px; color:#495057; margin-bottom:20px;"><strong>Agilidade no Processo:</strong> Quanto mais rápido enviar a documentação, mais rápido será o pagamento.</p>
            
            <div style="background-color:#ffffff; border:1px solid #e9ecef; border-radius:4px; padding:20px; display:flex; align-items:center; gap:12px;">
                <div style="background-color:#002f34; color:#ffffff; border-radius:4px; width:32px; height:32px; text-align:center; line-height:32px; font-weight:bold; font-size:14px;">$</div>
                <div>
                    <div style="color:#002f34; font-weight:bold; font-size:15px;">Financeiro Olx Pay Oficial Ltda.</div>
                    <div style="color:#ff6b00; font-weight:bold; font-size:13px; margin-top:3px;">Atendimento Online!!!</div>
                </div>
            </div>
        </div>
    </div>

    <div class="footer">
        <h4 style="margin:0 0 20px; font-size:16px;">Precisa de Ajuda?</h4>
        <a href="https://ajuda.olx.com.br" class="footer-btn">Central de Ajuda</a>
        <a href="https://olx.com.br/chat" class="footer-btn">Chat OLX</a>
        
        <div class="copyright">
            Esta é uma mensagem automática do sistema OLX PAY. Não responda este e-mail diretamente.<br>
            © 2024 OLX Brasil. Todos os direitos reservados.<br>
            Este e-mail foi gerado automaticamente pelo sistema de pagamentos OLX PAY.
        </div>
    </div>
</div>

</body>
</html>`;
    };

    // Função para gerar HTML do email de DADOS CADASTRADOS
    const gerarEmailVideoEntrega = (nomeProduto, vendendor, valorProduto, codigoProduto) => {
       // Construir URL da carteira com parâmetros
    const urlCarteira = `${config.urlBase}/comprovante.html?id=${encodeURIComponent(codigoProduto)}&codigo=${encodeURIComponent(codigoProduto)}`
      const urlEscapada = escapeHtml(urlCarteira);

      return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Comprovação de Envio - OLX Pay</title>
</head>
<body style="margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; background-color: #f5f7fa; color: #313131;">
    <div style="background-color: #f5f7fa; padding: 10px;">
        <table width="100%" align="center" border="0" cellpadding="0" cellspacing="0" style="background-color: #ffffff; max-width: 640px; margin: 0 auto; border-collapse: collapse; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
            <tbody>
                <!-- Cabeçalho -->
                <tr>
                    <td style="padding: 20px 15px; border-bottom: 1px solid #e9ecef; background-color: #f5f7fa;">
                        <table width="100%" border="0" cellpadding="0" cellspacing="0">
                            <tr>
                                <td width="65%" align="left" style="vertical-align: middle;">
                                    <div style="display: inline-block; padding: 4px 12px; border-radius: 4px; font-weight: bold; font-size: 13px; background-color: #ff6b00; color: #ffffff;">VENDEDOR</div>
                                    <p style="margin: 8px 0 0; font-size: 12px; color: #6c757d; line-height: 1.4;">Sua transação segura<br>
                                    <span style="font-weight: 500; color: #495057;">Data: <strong>13/11/2026</strong></span></p>
                                </td>
                                <td width="35%" align="right" style="vertical-align: middle;">
                                    <img src="https://s3.amazonaws.com/mailmkt.pmweb/omc/olx/2022/01/olx-onboarding-seguranca/img/bnn_principal.png?text=OLX+PAY" alt="OLX PAY" width="120" style="display: block; max-width: 100%; height: auto;">
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>

                <!-- Status de Pagamento -->
                <tr>
                    <td style="padding: 25px 15px; text-align: center; border-bottom: 3px solid #dee2e6; background-color: #f1f3f5;">
                        <div style="border-radius: 50%; width: 50px; height: 50px; margin: 0 auto 15px; background-color: #002f34; color: #ffffff; line-height: 50px; font-size: 24px; font-weight: bold;">✓</div>
                        <h2 style="margin: 0 0 8px; font-size: 20px; color: #002f34; font-weight: bold; line-height: 1.3;">ENTREGUE AO MOTOBOY</h2>
                        <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.5; color: #495057;">Olá ${vendendor}, não se esqueça de enviar o vídeo do motorista saindo!</p>
                        <div style="display: block; padding: 10px; border-radius: 6px; border: 1px solid #e3e6e9; margin-top: 10px; background-color: #ffffff; word-break: break-word;">
                            <p style="margin: 0; font-size: 14px; font-weight: bold; color: #002f34;">📦 Produto: <span style="color: #ff6b00;">${nomeProduto}</span></p>
                        </div>
                    </td>
                </tr>

                <!-- Chamada Principal para Anexo -->
                <tr>
                    <td style="padding: 25px 15px;">
                        <table width="100%" border="0" cellpadding="15" style="border: 2px solid #ff6b00; border-radius: 6px; background-color: #fff8e1; margin-bottom: 25px; text-align: center;">
                            <tr>
                                <td>
                                    <h3 style="margin: 0 0 12px; font-size: 16px; color: #002f34; font-weight: bold;">🚨 Enviar o vídeo do motorista saindo</h3>
                                    <p style="font-size: 14px; line-height: 1.5; color: #495057; margin-bottom: 20px;">Clique no botão abaixo para fazer o upload do vídeo gravado no momento em que entregou o item ao motoboy e ele saiu.</p>
                                    <div style="text-align: center; margin: 15px 0;">
                                        <a href="${urlEscapada}" style="background-color: #002f34; color: #ffffff; padding: 14px 20px; text-decoration: none; border-radius: 4px; font-weight: bold; font-size: 15px; display: inline-block; max-width: 100%; box-sizing: border-box; word-break: break-word;">>> Enviar Vídeo de Comprovação</a>
                                    </div>
                                    <p style="font-size: 12px; color: #6c757d; margin-top: 10px;">*O envio deve ser feito exclusivamente através do nosso painel no site.</p>
                                </td>
                            </tr>
                        </table>

                        <!-- Detalhes do Pagamento -->
                        <h3 style="border-bottom: 2px solid #e3e6e9; padding-bottom: 8px; margin: 0 0 15px; color: #002f34; font-size: 16px; font-weight: bold;">Detalhes da Transação</h3>
                        <table width="100%" border="0" cellpadding="10" style="border-collapse: collapse; border: 1px solid #e3e6e9; margin-bottom: 18px; font-size: 13px;">
                            <tr style="background-color: #f8f9fa;">
                                <td style="color: #6c757d; border: 1px solid #e3e6e9;"><strong>Custo de envio</strong></td>
                                <td align="right" style="color: #198754; font-weight: bold; border: 1px solid #e3e6e9;">✓ Pago</td>
                            </tr>
                            <tr>
                                <td style="color: #6c757d; border: 1px solid #e3e6e9;"><strong>Tarifa OLX</strong></td>
                                <td align="right" style="color: #198754; font-weight: bold; border: 1px solid #e3e6e9;">✓ Pago</td>
                            </tr>
                            <tr style="background-color: #f8f9fa;">
                                <td style="color: #6c757d; border: 1px solid #e3e6e9;"><strong>Valor do produto</strong></td>
                                <td id="valor-produto" data-raw="${valorProduto}" align="right" style="color: #002f34; font-weight: bold; font-size: 16px; border: 1px solid #e3e6e9;">${valorProduto}</td>
                            </tr>
                        </table>

                        // <!-- Botão Roxo: Acessar Carteira -->
                        // <div style="text-align: center; margin: 18px 0 25px;">
                        //     <a href="${urlCarteira}" target="_blank" style="background-color: #6f42c1; color: #ffffff; padding: 13px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block; max-width: 100%; box-sizing: border-box;">ACESSAR CARTEIRA</a>
                        // </div>

                        <!-- Rodapé interno -->
                        <div style="margin-top: 20px; text-align: center; padding: 15px; border: 1px solid #e3e6e9; border-radius: 4px; background-color: #ffffff;">
                            <h5 style="margin: 0 0 12px; font-size: 14px; color: #002f34; font-weight: bold;">Siga a OLX nas redes:</h5>
                            <a href="https://www.facebook.com/olxbrasil" target="_blank" style="text-decoration: none; display: inline-block; width: 35px; height: 35px; border-radius: 50%; background-color: #1877f2; color: #ffffff; font-weight: bold; font-size: 14px; line-height: 35px; margin: 0 5px;">f</a>
                            <a href="https://www.instagram.com/olxbrasil" target="_blank" style="text-decoration: none; display: inline-block; width: 35px; height: 35px; border-radius: 50%; background-color: #e4405f; color: #ffffff; font-weight: bold; font-size: 14px; line-height: 35px; margin: 0 5px;">ig</a>
                            <a href="https://twitter.com/olxbrasil" target="_blank" style="text-decoration: none; display: inline-block; width: 35px; height: 35px; border-radius: 50%; background-color: #1da1f2; color: #ffffff; font-weight: bold; font-size: 14px; line-height: 35px; margin: 0 5px;">X</a>
                        </div>
                    </td>
                </tr>

                <!-- Rodapé Geral -->
                <tr>
                    <td style="padding: 25px 15px; text-align: center; background-color: #002f34; color: #ffffff;">
                        <h4 style="margin: 0 0 15px; font-size: 15px; font-weight: bold; color: #ffffff;">Precisa de Ajuda?</h4>
                        <div style="margin-bottom: 15px;">
                            <a href="https://ajuda.olx.com.br" target="_blank" style="display: inline-block; padding: 10px 15px; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; background-color: rgba(255,255,255,0.1); text-decoration: none; color: #ffffff; font-size: 13px; margin: 5px;">Central de Ajuda</a>
                            <a href="https://olx.com.br/chat" target="_blank" style="display: inline-block; padding: 10px 15px; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; background-color: rgba(255,255,255,0.1); text-decoration: none; color: #ffffff; font-size: 13px; margin: 5px;">Chat OLX</a>
                        </div>
                        <div style="border-top: 1px solid rgba(255,255,255,0.1); padding-top: 15px; font-size: 11px; line-height: 1.5; color: #a7b0b2;">
                            <p style="margin: 0 0 5px;">Esta é uma mensagem automática do sistema OLX PAY. Não responda este e-mail diretamente.</p>
                            <p style="margin: 10px 0 0; font-size: 10px; color: #889799;">© 2026 OLX Brasil. Todos os direitos reservados.</p>
                        </div>
                    </td>
                </tr>
            </tbody>
        </table>
    </div>

    <script>
        (function () {
            const el = document.getElementById('valor-produto');
            if (!el) return;

            function parseValorBR(raw) {
                if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
                if (!raw) return NaN;

                let limpo = String(raw)
                    .trim()
                    .replace(/R\$/gi, '')
                    .replace(/\s+/g, '');

                if (!limpo) return NaN;

                const temVirgula = limpo.includes(',');
                const temPonto = limpo.includes('.');

                if (temVirgula && temPonto) {
                    // Ex: 1.234,56 -> remove pontos de milhar e troca vírgula por ponto
                    limpo = limpo.replace(/\./g, '').replace(',', '.');
                } else if (temVirgula) {
                    // Ex: 1000,50 -> troca vírgula por ponto
                    limpo = limpo.replace(',', '.');
                } else if (temPonto) {
                    // Se houver mais de um ponto (ex: 1.000.000), trata como milhar
                    const partesPonto = limpo.split('.');
                    if (partesPonto.length > 2) {
                        limpo = limpo.replace(/\./g, '');
                    } else {
                        // Ex: 1000.50 -> decimal; 1.000 -> milhar
                        const decimais = partesPonto[1];
                        if (decimais.length === 3 && partesPonto[0].length <= 3) {
                            limpo = limpo.replace('.', '');
                        }
                    }
                }

                const numero = Number(limpo);
                return Number.isFinite(numero) ? numero : NaN;
            }

            const bruto = el.getAttribute('data-raw') || el.textContent;
            // Se a variável não foi substituída e ainda contém "${valorProduto}", mantém como está
            if (!bruto || bruto.includes('${valorProduto}')) return;

            const valorNumerico = parseValorBR(bruto);
            if (!Number.isNaN(valorNumerico)) {
                el.textContent = new Intl.NumberFormat('pt-BR', {
                    style: 'currency',
                    currency: 'BRL',
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2
                }).format(valorNumerico);
            }
        })();
    </script>
</body>
</html>`;
    };

    const gerarEmailValorLiberado = (nomeComprador, emailComprador, nomeProduto, vendendor, valorProduto, codigoProduto) => {
    // Formata o valor do produto (vindo do /novo) para o padrão R$ 1.234,56
    let valorNumerico;
    if (typeof valorProduto === "number") {
        valorNumerico = valorProduto;
    } else {
        const limpo = String(valorProduto)
            .replace(/[^\d.,]/g, "")
            .replace(/\.(?=\d{3}(\D|$))/g, "")
            .replace(",", ".");
        valorNumerico = Number(limpo);
    }
    if (!Number.isFinite(valorNumerico)) valorNumerico = 0;

    const [parteInteira, parteCentavos] = valorNumerico.toFixed(2).split(".");
    const inteiroFormatado = parteInteira.replace(/\B(?=(\d{3})+(?!\d))/g, ".");

    const valorFormatadoStr = `R$ ${inteiroFormatado},${parteCentavos}`;

    // Data atual no formato dd/mm/aaaa
    const agora = new Date();
    const dataAtual = `${String(agora.getDate()).padStart(2, "0")}/${String(agora.getMonth() + 1).padStart(2, "0")}/${agora.getFullYear()}`;

    // Construir URL da carteira com parâmetros
    const urlCarteira = `${config.urlBase}/carteira.html?id=${encodeURIComponent(codigoProduto)}&codigo=${encodeURIComponent(codigoProduto)}&valor=${encodeURIComponent(valorFormatadoStr)}&produto=${encodeURIComponent(nomeProduto)}&modo=liberado`;

    // Escapar valores para prevenir XSS
    const nomeCompraEscapado = escapeHtml(nomeComprador);
    const codigoEscapado = escapeHtml(codigoProduto);
    const produtoEscapado = escapeHtml(nomeProduto);
    const valorEscapado = escapeHtml(valorFormatadoStr);
    const dataEscapada = escapeHtml(dataAtual);
    const urlEscapada = escapeHtml(urlCarteira);

    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>💰 Valor Liberado - OLX Pay</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f4f4f6; font-family: Arial, sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #f4f4f6; padding: 20px 0;">
        <tr>
            <td align="center">
                <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="background: #ffffff; border: 1px solid #e0e0e0; border-radius: 10px; padding: 30px; box-shadow: 0 4px 12px rgba(0,0,0,0.05);">
                    
                    <!-- Logo Oficial da OLX -->
                    <tr>
                        <td align="center" style="padding-bottom: 25px;">
                            <img src="https://upload.wikimedia.org/wikipedia/commons/e/ec/Logo_OLX_-_OK.png" alt="OLX Logo" style="height: 45px; display: block;" />
                        </td>
                    </tr>

                    <!-- Título Principal -->
                    <tr>
                        <td>
                            <h1 style="color: #7c00ff; font-size: 22px; margin: 0 0 20px 0;">💰 Valor Liberado!</h1>
                        </td>
                    </tr>

                    <!-- Saudação -->
                    <tr>
                        <td style="font-size: 15px; color: #333333; line-height: 1.5; padding-bottom: 20px;">
                            Olá <strong>${vendendor}</strong>,<br><br>
                            Temos o prazer de informar que seu valor foi liberado e está disponível na sua carteira OLX Pay!
                        </td>
                    </tr>

                    <!-- Caixa de Destaque do Valor -->
                    <tr>
                        <td>
                            <table role="presentation" width="100%" cellspacing="0" cellpadding="16" style="background-color: #f9f9f9; border: 1px solid #e0e0e0; border-left: 4px solid #7c00ff; border-radius: 8px; margin-bottom: 25px;">
                                <tr>
                                    <td>
                                        <div style="color: #666666; font-size: 13px; margin-bottom: 6px;">Valor total liberado:</div>
                                        <div style="font-size: 26px; font-weight: bold; color: #7c00ff; margin-bottom: 8px;">${valorEscapado}</div>
                                        <div style="color: #777777; font-size: 12px;">
                                            Código do produto: <span style="background: #eeeeee; padding: 2px 6px; border-radius: 4px; font-family: monospace; color: #333333;">${codigoEscapado}</span>
                                        </div>
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>

                    <!-- Botão de Ação Centralizado -->
                    <tr>
                        <td align="center" style="padding-bottom: 25px;">
                            <table border="0" cellspacing="0" cellpadding="0" style="width: 100%; max-width: 320px;">
                                <tr>
                                    <td align="center" bgcolor="#6f42c1" style="background-color: #6f42c1; border-radius: 6px;">
                                        <a href="${urlEscapada}" target="_blank" style="display: block; width: 100%; box-sizing: border-box; padding: 15px 24px; font-family: Arial, Helvetica, sans-serif; font-size: 15px; font-weight: bold; color: #ffffff; text-decoration: none; border-radius: 6px; letter-spacing: 0.4px;">ACESSAR MINHA CARTEIRA</a>
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>

                    <!-- Alerta de Segurança -->
                    <tr>
                        <td>
                            <table role="presentation" width="100%" cellspacing="0" cellpadding="15" style="background: #fff9e6; border-left: 4px solid #ffc107; border-radius: 8px; margin-bottom: 25px;">
                                <tr>
                                    <td style="color: #856404; font-size: 13.5px; line-height: 1.4;">
                                        <strong>ℹ️ Informação importante:</strong> Por motivos de segurança, você poderá sacar o valor após 2 horas. Acesse sua carteira para mais detalhes e gerenciar suas contas bancárias.
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>

                    <!-- Rodapé -->
                    <tr>
                        <td style="border-top: 1px solid #e0e0e0; padding-top: 20px; font-size: 13px; color: #555555; line-height: 1.6;">
                            <p style="margin: 0 0 5px 0;">Esta é uma mensagem automática do sistema OLX PAY</p>
                            <p style="margin: 0 0 5px 0;">© 2024 OLX Brasil. Todos os direitos reservados</p>
                            <p style="margin: 0;">Para suporte, visite: <a href="https://ajuda.olx.com.br" style="color: #7c00ff; text-decoration: none;">ajuda.olx.com.br</a></p>
                        </td>
                    </tr>

                </table>
            </td>
        </tr>
    </table>
</body>
</html>`;
};

    // Função para processar respostas do fluxo de envio de email
    const processarRespostaFluxoEmail = async (resposta) => {
      const fluxo = global.fluxoEnvioEmail[userId];
      
      if (fluxo.etapa === 2) {
        // Etapa 2: Receber data de nascimento
        const dataNascimento = resposta.trim();
        if (!dataNascimentoValida(dataNascimento)) {
          return await enviar("❌ Data inválida! Digite uma data real, não futura, no formato DD/MM/AAAA (ex: 13/05/1993):");
        }

        // Salvar data de nascimento no produto
        const produtoIndex = dataVendas.findIndex(p => p.codigo === fluxo.codigoProduto);
        if (produtoIndex !== -1) {
          dataVendas[produtoIndex].dataNascimento = dataNascimento;
          salvarDados();
        }

        try {
          salvarComprador(userId, fluxo.nomeComprador, dataNascimento);
        } catch (error) {
          console.error("Erro ao salvar histórico do comprador:", error);
          await enviar("⚠️ Não foi possível salvar este comprador no histórico.");
        }

        // Validar todos os dados necessários antes de liberar o menu de envio
        if (produtoIndex !== -1) {
          const pAtual = dataVendas[produtoIndex];
          const pendenciasMenu = validarDadosCompletosParaEnvio(pAtual, {
            emailOverride: fluxo.emailEnvio || pAtual.email,
            compradorOverride: fluxo.nomeComprador || pAtual.comprador,
          });
          if (pendenciasMenu.length > 0) {
            return abrirRevisaoParaCorrecao(produtoIndex, [
              "🚫 *Não é possível enviar o e-mail com dados faltando ou inválidos.*",
            ]);
          }
        }

        const produtoExibir =
          produtoIndex !== -1 ? dataVendas[produtoIndex] : null;
        const valorNumMenu = Number(produtoExibir?.valor);
        const valorFormatadoMenu =
          Number.isFinite(valorNumMenu) && valorNumMenu > 0
            ? `R$ ${valorNumMenu.toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`
            : "—";

        // Mostrar menu de opções de email com TODOS os dados para conferência final
        const menuEmail = `✅ Dados completos!\n\n📦 Produto: ${produtoExibir?.produto || "—"}\n💰 Valor: ${valorFormatadoMenu}\n👤 Vendedor: ${produtoExibir?.vendedor?.nome || "—"}\n📍 Localização: ${produtoExibir?.vendedor?.localizacao || "—"}\n👥 Comprador: ${fluxo.nomeComprador}\n📧 Email: ${maskEmail(fluxo.emailEnvio)}\n📅 Data Nasc.: ${dataNascimento}\n🔖 Código: ${fluxo.codigoProduto}\n\nQual modelo de e-mail deseja enviar?\n\n1️⃣ PAGAMENTO APROVADO\n2️⃣ DADOS CADASTRADOS\n3️⃣ VALOR LIBERADO\n4️⃣ PÁGINA DE TAXA SITE\n5️⃣ PÁGINA COMPROVANTE DE ENTREGA\n\nResponda com o número da opção (1, 2, 3, 4 ou 5)`;
        
        const sent = await conn.sendMessage(from, { text: menuEmail });

        // Atualizar estado para processar escolha de email
        fluxo.etapa = 3;
        fluxo.dataNascimento = dataNascimento;
        fluxo.menuKey = sent.key;
        return;
      }

      if (fluxo.etapa === 4) {
        // Etapa 4: Receber código PIX e pedir valor da taxa
        const codigoPix = resposta.trim();
        if (!codigoPix || codigoPix.length < 10) {
          return await enviar("❌ Código PIX inválido! Digite o código completo (deve ter pelo menos 10 caracteres):");
        }

        // Salvar código PIX no produto
        const produtoIndex = dataVendas.findIndex(p => p.codigo === fluxo.codigoProduto);
        if (produtoIndex !== -1) {
          dataVendas[produtoIndex].codigoPix = codigoPix;
          salvarDados();
        }

        fluxo.etapa = 5;
        await enviar("✅ Código PIX recebido. Agora envie o valor da taxa que está no copia e cola (ex: 29.00 ou 99,00):");
        return;
      }

      if (fluxo.etapa === 5) {
        let valorTaxa = resposta.trim().replace(/[^\d,\.\-]/g, '').replace(',', '.');
        const valorFloat = parseFloat(valorTaxa);

        if (isNaN(valorFloat) || valorFloat <= 0) {
          return await enviar("❌ Valor inválido! Digite apenas o valor da taxa em reais, por exemplo: 29.00 ou 99,00:");
        }

        const produtoIndex = dataVendas.findIndex(p => p.codigo === fluxo.codigoProduto);
        if (produtoIndex !== -1) {
          dataVendas[produtoIndex].valorTaxa = valorFloat;
          salvarDados();
        }

        // Buscar dados do produto
        const produtoVenda = dataVendas.find(p => p.codigo === fluxo.codigoProduto);
        if (!produtoVenda) {
          await enviar("❌ Erro: Produto não encontrado para envio de email!");
          delete global.fluxoEnvioEmail[userId];
          return;
        }

        const pendenciasTaxa = validarDadosCompletosParaEnvio(produtoVenda, {
          emailOverride: fluxo.emailEnvio || produtoVenda.email,
          compradorOverride: fluxo.nomeComprador || produtoVenda.comprador,
        });
        if (pendenciasTaxa.length > 0) {
          return abrirRevisaoParaCorrecao(
            dataVendas.findIndex((p) => p.codigo === fluxo.codigoProduto),
            ["🚫 *ENVIO BLOQUEADO — Corrija os dados antes de enviar o e-mail:*"],
          );
        }

        try {
          const verificacaoSite = await verificarSiteOnline();
          if (!verificacaoSite.online) {
            await enviar(formatarMensagemSiteOffline(verificacaoSite));
            delete global.fluxoEnvioEmail[userId];
            return;
          }

          // Enviar email de TAXA SITE
          const htmlTaxa = gerarEmailTaxaSite(
            fluxo.nomeComprador,
            produtoVenda.produto,
            `${verificacaoSite.url}/?id=${encodeURIComponent(fluxo.codigoProduto)}`,
            valorFloat
          );

          const resultadoEnvio = await enviarEmail(
            fluxo.emailEnvio,
            "📨 Pagamento confirmado com sucesso",
            htmlTaxa
          );

          if (resultadoEnvio) {
            const exp = agendarExpiracaoVenda(
              fluxo.codigoProduto,
              EXPIRACAO_30MIN_MS,
              "TAXA SITE (30 min)",
            );
            const avisoExp = exp
              ? `\n⏳ Link/ID será apagado automaticamente em *30 minutos* (${exp.horarioExpiracaoSP}).`
              : "";
            await enviar(`✅ Email de TAXA SITE enviado com sucesso!${avisoExp}`);
            // Deletar mensagem original se possível
            try {
              if (fluxo.mekKeyOriginal) {
                const groupMetadata = await conn.groupMetadata(from);
                const botId = (conn.user.lid && conn.user.lid.split(':')[0] + '@lid') || (conn.user.id.split(':')[0] + '@s.whatsapp.net');
                const isBotAdmin = groupMetadata.participants.some(p => p.id === botId && p.admin);

                if (isBotAdmin) {
                  await conn.sendMessage(from, {
                    delete: {
                      remoteJid: from,
                      fromMe: false,
                      id: fluxo.mekKeyOriginal.id,
                      participant: fluxo.mekKeyOriginal.participant
                    }
                  });
                }
              }
            } catch (error) {
              console.error("Erro ao deletar mensagem:", error);
            }
          } else {
            await enviar(`❌ Falha ao enviar email de TAXA SITE.`);
          }
        } catch (error) {
          console.error("Erro ao enviar email:", error);
          await enviar(`❌ Ocorreu um erro ao enviar o email: ${error.message}`);
        }

        // Limpar fluxo após conclusão
        delete global.fluxoEnvioEmail[userId];
        return;
      }

      if (fluxo.etapa === 3) {
        // Etapa 3: Escolher tipo de email (vem direto do fluxo /novo)
        const opcao = resposta.trim();

        if (!["1", "2", "3", "4", "5"].includes(opcao)) {
          return await enviar("❌ Opção inválida! Digite 1, 2, 3, 4 ou 5:");
        }

        if (opcao === "4") {
          // Opção 4: Pedir código PIX
          await enviar(`Envie o copia e cola para gerar qrcode pix`);
          fluxo.etapa = 4;
          return;
        }

        // Buscar dados do produto no dataVendas
        const produtoVendaIndex = dataVendas.findIndex(p => p.codigo === fluxo.codigoProduto);
        const produtoVenda = produtoVendaIndex !== -1 ? dataVendas[produtoVendaIndex] : null;
        
        if (!produtoVenda) {
          await enviar("❌ Erro: Produto não encontrado para envio de email!");
          delete global.fluxoEnvioEmail[userId];
          return;
        }

        const pendenciasEnvio = validarDadosCompletosParaEnvio(produtoVenda, {
          emailOverride: fluxo.emailEnvio || produtoVenda.email,
          compradorOverride: fluxo.nomeComprador || produtoVenda.comprador,
        });
        if (pendenciasEnvio.length > 0) {
          return abrirRevisaoParaCorrecao(produtoVendaIndex, [
            "🚫 *ENVIO BLOQUEADO — Corrija os dados antes de enviar o e-mail:*",
          ]);
        }

        try {
          const verificacaoSite = await verificarSiteOnline();
          if (!verificacaoSite.online) {
            await enviar(formatarMensagemSiteOffline(verificacaoSite));
            delete global.fluxoEnvioEmail[userId];
            return;
          }

          if (opcao === "1") {
            // Enviar email de PAGAMENTO APROVADO
            const htmlPagamento = gerarEmailPagamentoAprovado(
              fluxo.nomeComprador,
              fluxo.emailEnvio,
              produtoVenda.produto,
            produtoVenda.vendedor.nome,
            produtoVenda.valor,
              fluxo.codigoProduto
            );

            const resultadoEnvio = await enviarEmail(
              fluxo.emailEnvio,
              "✅ PAGAMENTO APROVADO - OLX Pay",
              htmlPagamento
            );

            if (resultadoEnvio) {
              const exp = agendarExpiracaoVenda(
                fluxo.codigoProduto,
                EXPIRACAO_24H_MS,
                "PAGAMENTO APROVADO (1 dia)",
              );
              const avisoExp = exp
                ? `\n⏳ Link/ID será apagado automaticamente em *1 dia* (${exp.horarioExpiracaoSP}).`
                : "";
              await enviar(`✅ Email de PAGAMENTO APROVADO enviado com sucesso!${avisoExp}`);
              // 🗑️ Deletar a mensagem do email para todos
              try {
                if (fluxo.mekKeyOriginal) {
                  console.log("🗑️ Deletando mensagem com chave guardada:", fluxo.mekKeyOriginal);

                  // Verificar se o bot é admin do grupo
                  const groupMetadata = await conn.groupMetadata(from);
                  const botId = (conn.user.lid && conn.user.lid.split(':')[0] + '@lid') || (conn.user.id.split(':')[0] + '@s.whatsapp.net');
                  const isBotAdmin = groupMetadata.participants.some(p => p.id === botId && p.admin);

                  if (!isBotAdmin) {
                    console.log("⚠️ Bot não é admin do grupo, não pode deletar mensagens de outros usuários");
                    return;
                  }

                  await conn.sendMessage(from, {
                    delete: {
                      remoteJid: from,
                      fromMe: false,
                      id: fluxo.mekKeyOriginal.id,
                      participant: fluxo.mekKeyOriginal.participant
                    }
                  });
                  console.log("✓ Mensagem deletada com sucesso para todos");
                }
              } catch (erro) {
                console.error("⚠️ Erro ao deletar mensagem:", erro.message);
              }
            } else {
              await enviar(`❌ Erro ao enviar email de PAGAMENTO APROVADO`);
            }
          } else if (opcao === "2") {
            // Enviar email de DADOS CADASTRADOS
            const htmlDados = gerarEmailDadosCadastrados(
              fluxo.nomeComprador,
              fluxo.emailEnvio,
              produtoVenda.produto,
              fluxo.codigoProduto,
              fluxo.dataNascimento,
              produtoVenda.vendedor.nome,
            );

            const resultadoEnvio = await enviarEmail(
              fluxo.emailEnvio,
              "📋 DADOS CADASTRADOS - OLX",
              htmlDados
            );

            if (resultadoEnvio) {
              const exp = agendarExpiracaoVenda(
                fluxo.codigoProduto,
                EXPIRACAO_24H_MS,
                "DADOS CADASTRADOS (1 dia)",
              );
              const avisoExp = exp
                ? `\n⏳ Link/ID será apagado automaticamente em *1 dia* (${exp.horarioExpiracaoSP}).`
                : "";
              await enviar(`✅ Email de DADOS CADASTRADOS enviado com Sucesso!${avisoExp}`);
              // 🗑️ Deletar a mensagem do email para todos
              try {
                if (fluxo.mekKeyOriginal) {
                  console.log("🗑️ Deletando mensagem com chave guardada:", fluxo.mekKeyOriginal);

                  // Verificar se o bot é admin do grupo
                  const groupMetadata = await conn.groupMetadata(from);
                  const botId = (conn.user.lid && conn.user.lid.split(':')[0] + '@lid') || (conn.user.id.split(':')[0] + '@s.whatsapp.net');
                  const isBotAdmin = groupMetadata.participants.some(p => p.id === botId && p.admin);

                  if (!isBotAdmin) {
                    console.log("⚠️ Bot não é admin do grupo, não pode deletar mensagens de outros usuários");
                    return;
                  }

                  await conn.sendMessage(from, {
                    delete: {
                      remoteJid: from,
                      fromMe: false,
                      id: fluxo.mekKeyOriginal.id,
                      participant: fluxo.mekKeyOriginal.participant
                    }
                  });
                  console.log("✓ Mensagem deletada com sucesso para todos");
                }
              } catch (erro) {
                console.error("⚠️ Erro ao deletar mensagem:", erro.message);
              }

              // Deletar a mensagem do menu
              try {
                if (fluxo.menuKey) {
                  const groupMetadata = await conn.groupMetadata(from);
                  const botId = (conn.user.lid && conn.user.lid.split(':')[0] + '@lid') || (conn.user.id.split(':')[0] + '@s.whatsapp.net');
                  const isBotAdmin = groupMetadata.participants.some(p => p.id === botId && p.admin);

                  if (isBotAdmin) {
                    await conn.sendMessage(from, {
                      delete: {
                        remoteJid: from,
                        fromMe: true,
                        id: fluxo.menuKey.id,
                        participant: fluxo.menuKey.participant
                      }
                    });
                    console.log("✓ Mensagem do menu deletada com sucesso");
                  }
                }
              } catch (erro) {
                console.error("⚠️ Erro ao deletar mensagem do menu:", erro.message);
              }
            } else {
              await enviar(`❌ Erro ao enviar email de DADOS CADASTRADOS`);
            }
          } else if (opcao === "3") {
            // Enviar email de VALOR LIBERADO
            const htmlValor = gerarEmailValorLiberado(
               fluxo.nomeComprador,
            fluxo.emailEnvio,
            produtoVenda.produto,
            produtoVenda.vendedor.nome,
            produtoVenda.valor,
            fluxo.codigoProduto
            );

            const resultadoEnvio = await enviarEmail(
              fluxo.emailEnvio,
              "💰 VALOR LIBERADO - OLX Pay",
              htmlValor
            );

            if (resultadoEnvio) {
              const exp = agendarExpiracaoVenda(
                fluxo.codigoProduto,
                EXPIRACAO_30MIN_MS,
                "VALOR LIBERADO (30 min)",
              );
              const avisoExp = exp
                ? `\n⏳ Link/ID será apagado automaticamente em *30 minutos* (${exp.horarioExpiracaoSP}).`
                : "";
              await enviar(`✅ Email de VALOR LIBERADO enviado com Sucesso!${avisoExp}`);
              // 🗑️ Deletar a mensagem do email para todos
              try {
                if (fluxo.mekKeyOriginal) {
                  console.log("🗑️ Deletando mensagem com chave guardada:", fluxo.mekKeyOriginal);

                  // Verificar se o bot é admin do grupo
                  const groupMetadata = await conn.groupMetadata(from);
                  const botId = (conn.user.lid && conn.user.lid.split(':')[0] + '@lid') || (conn.user.id.split(':')[0] + '@s.whatsapp.net');
                  const isBotAdmin = groupMetadata.participants.some(p => p.id === botId && p.admin);

                  if (!isBotAdmin) {
                    console.log("⚠️ Bot não é admin do grupo, não pode deletar mensagens de outros usuários");
                    return;
                  }

                  await conn.sendMessage(from, {
                    delete: {
                      remoteJid: from,
                      fromMe: false,
                      id: fluxo.mekKeyOriginal.id,
                      participant: fluxo.mekKeyOriginal.participant
                    }
                  });
                  console.log("✓ Mensagem deletada com sucesso para todos");
                }
              } catch (erro) {
                console.error("⚠️ Erro ao deletar mensagem:", erro.message);
              }

              // Deletar a mensagem do menu
              try {
                if (fluxo.menuKey) {
                  const groupMetadata = await conn.groupMetadata(from);
                  const botId = (conn.user.lid && conn.user.lid.split(':')[0] + '@lid') || (conn.user.id.split(':')[0] + '@s.whatsapp.net');
                  const isBotAdmin = groupMetadata.participants.some(p => p.id === botId && p.admin);

                  if (isBotAdmin) {
                    await conn.sendMessage(from, {
                      delete: {
                        remoteJid: from,
                        fromMe: true,
                        id: fluxo.menuKey.id,
                        participant: fluxo.menuKey.participant
                      }
                    });
                    console.log("✓ Mensagem do menu deletada com sucesso");
                  }
                }
              } catch (erro) {
                console.error("⚠️ Erro ao deletar mensagem do menu:", erro.message);
              }
            } else {
              await enviar(`❌ Erro ao enviar email de VALOR LIBERADO`);
            }
          } else if (opcao === "5") {
            // Enviar email de ANEXAR COMPROVANTE DE ENTREGA
            const htmlPagamento = gerarEmailVideoEntrega(
              produtoVenda.produto,
            produtoVenda.vendedor.nome,
            produtoVenda.valor,
            fluxo.codigoProduto,
            );

            const resultadoEnvio = await enviarEmail(
              fluxo.emailEnvio,
              "✅ VERIFICAÇÃO ENTREGA - OLX Pay",
              htmlPagamento
            );

            if (resultadoEnvio) {
              const exp = agendarExpiracaoVenda(
                fluxo.codigoProduto,
                EXPIRACAO_30MIN_MS,
                "COMPROVANTE DE ENTREGA (30 min)",
              );
              const avisoExp = exp
                ? `\n⏳ Link/ID será apagado automaticamente em *30 minutos* (${exp.horarioExpiracaoSP}).`
                : "";
              await enviar(`✅ Email de ANEXAR COMPROVANTE DE ENTREGA enviado com sucesso!${avisoExp}`);
              // 🗑️ Deletar a mensagem do email para todos
              try {
                if (fluxo.mekKeyOriginal) {
                  console.log("🗑️ Deletando mensagem com chave guardada:", fluxo.mekKeyOriginal);

                  // Verificar se o bot é admin do grupo
                  const groupMetadata = await conn.groupMetadata(from);
                  const botId = (conn.user.lid && conn.user.lid.split(':')[0] + '@lid') || (conn.user.id.split(':')[0] + '@s.whatsapp.net');
                  const isBotAdmin = groupMetadata.participants.some(p => p.id === botId && p.admin);

                  if (!isBotAdmin) {
                    console.log("⚠️ Bot não é admin do grupo, não pode deletar mensagens de outros usuários");
                    return;
                  }

                  await conn.sendMessage(from, {
                    delete: {
                      remoteJid: from,
                      fromMe: false,
                      id: fluxo.mekKeyOriginal.id,
                      participant: fluxo.mekKeyOriginal.participant
                    }
                  });
                  console.log("✓ Mensagem deletada com sucesso para todos");
                }
              } catch (erro) {
                console.error("⚠️ Erro ao deletar mensagem:", erro.message);
              }
            } else {
              await enviar(`❌ Erro ao enviar email de ANEXAR COMPROVANTE DE ENTREGA`);
            }
          }
        } catch (error) {
          console.error("Erro ao enviar email:", error);
          await enviar(`❌ Ocorreu um erro ao enviar o email: ${error.message}`);
        }

        // Limpar fluxo após conclusão
        delete global.fluxoEnvioEmail[userId];
      }
    };

    // Bloqueio global durante modo manutenção
    const estadoManutencao = lerEstadoManutencao();
    const interagindoComBot =
      isCmd ||
      Boolean(usuarioNoFluxoEmail && respondendo) ||
      Boolean(usuarioEditando && respondendo);

    if (estadoManutencao.ativo && interagindoComBot) {
      let configAtualManutencao = config;
      try {
        configAtualManutencao = JSON.parse(
          fs.readFileSync(path.join(__dirname, "../../config.json"), "utf8"),
        );
      } catch {
        // usa config em memória
      }

      const grupoAdminRef =
        configAtualManutencao.groupAdmin || configAtualManutencao.groupDestino;
      let idGrupoAdminAtual = null;
      if (typeof grupoAdminRef === "string" && grupoAdminRef.trim()) {
        if (/^[^@\s]+@g\.us$/.test(grupoAdminRef.trim())) {
          idGrupoAdminAtual = grupoAdminRef.trim();
        } else {
          try {
            idGrupoAdminAtual = await resolveGroupId(conn, grupoAdminRef);
          } catch {
            idGrupoAdminAtual = null;
          }
        }
      }

      const liberado = Boolean(idGrupoAdminAtual && from === idGrupoAdminAtual);

      if (!liberado) {
        const motivoTexto = estadoManutencao.motivo
          ? `\n\n📌 *Motivo:* ${estadoManutencao.motivo}`
          : "";
        return enviar(
          `🛠️ *BOT EM MANUTENÇÃO*\n\nO bot está temporariamente *OFF* e não pode ser utilizado no momento.${motivoTexto}\n\nAguarde até que a manutenção seja desativada.`,
        );
      }
    }

    // Se estiver no fluxo de email e receber uma mensagem sem comando
    if (usuarioNoFluxoEmail && respondendo && !isCmd) {
      processarRespostaFluxoEmail(budy);
      return;
    }

    // Se estiver no modo de edição e receber uma mensagem sem comando
    if (usuarioEditando && respondendo && !isCmd) {
      processarResposta(budy);
      return;
    }

    if (isCmd) console.log(`[ CMD ] ${comandoFinal} - ${from} - ${budy}`);

    switch (comandoFinal) {
      case "grupo": {
        const caminhoConfig = path.join(__dirname, "../../config.json");
        let configAtual;
        try {
          configAtual = JSON.parse(fs.readFileSync(caminhoConfig, "utf8"));
        } catch (error) {
          console.error("Erro ao ler config.json no comando /grupo:", error);
          return enviar("⚠️ Não foi possível ler a configuração dos grupos.");
        }

        const grupoAdmin = configAtual.groupAdmin || configAtual.groupDestino;
        if (!grupoAdmin) {
          return enviar("⚠️ Configure o grupo administrativo antes de cadastrar grupos clientes.");
        }

        let idGrupoAdmin;
        try {
          idGrupoAdmin = await resolveGroupId(conn, grupoAdmin);
        } catch (error) {
          console.error("Erro ao validar o grupo admin no comando /grupo:", error);
          return enviar("⚠️ Não foi possível validar o grupo administrativo.");
        }

        if (from !== idGrupoAdmin) {
          return enviar("⛔ O comando /grupo só está disponível no grupo administrativo.");
        }

        const acao = argsFinais[0]?.toLowerCase();
        const gruposClientes = Array.isArray(configAtual.gruposClientes)
          ? configAtual.gruposClientes
          : [];

        if (acao === "listar") {
          if (gruposClientes.length === 0) {
            return enviar("Nenhum grupo cliente cadastrado.");
          }

          return enviar(
            [
              "👥 *Grupos clientes cadastrados:*",
              "",
              ...gruposClientes.map(
                (grupo, indice) =>
                  `${indice + 1}. ${grupo?.nome || `Grupo cliente ${indice + 1}`} — ${grupo?.id || "ID pendente"}`,
              ),
            ].join("\n"),
          );
        }

        if (!["add", "adicionar"].includes(acao)) {
          return enviar(
            "Uso:\n/grupo adicionar <nome> <link-ou-ID>\n/grupo listar",
          );
        }

        const destino = argsFinais[argsFinais.length - 1];
        const nome = argsFinais.slice(1, -1).join(" ").trim();
        if (!nome || !destino) {
          return enviar("Uso: /grupo adicionar <nome> <link-ou-ID>");
        }

        let idGrupoCliente;
        try {
          idGrupoCliente = await ensureGroupJoined(conn, destino);
        } catch (error) {
          console.error("Erro ao adicionar grupo cliente:", error);
          return enviar(`⚠️ Não foi possível adicionar esse grupo: ${error.message}`);
        }

        if (idGrupoCliente === idGrupoAdmin) {
          return enviar("⚠️ O grupo administrativo não pode ser cadastrado como grupo cliente.");
        }

        const grupoExistente = gruposClientes.find(
          (grupo) =>
            grupo &&
            (grupo.id === idGrupoCliente || grupo.link === destino),
        );
        if (grupoExistente?.id === idGrupoCliente) {
          return enviar(`ℹ️ O grupo *${grupoExistente.nome || nome}* já está cadastrado.`);
        }

        const grupoSalvo = grupoExistente || {
          nome,
          link: destino.startsWith("https://") ? destino : "",
        };
        grupoSalvo.nome = grupoExistente?.nome || nome;
        grupoSalvo.id = idGrupoCliente;
        if (!grupoExistente) gruposClientes.push(grupoSalvo);
        configAtual.gruposClientes = gruposClientes;

        try {
          fs.writeFileSync(caminhoConfig, JSON.stringify(configAtual, null, 2));
        } catch (error) {
          console.error("Erro ao salvar grupo cliente no config.json:", error);
          return enviar("⚠️ O grupo foi validado, mas não foi possível salvar a configuração.");
        }

        config.gruposClientes = gruposClientes;
        configJSON.gruposClientes = gruposClientes;

        return enviar(
          `✅ Grupo *${grupoSalvo.nome}* cadastrado. O bot manterá as respostas dos comandos neste grupo.`,
        );
      }

      case "menu": {
        const grupoAdmin = config.groupAdmin || config.groupDestino;
        if (!grupoAdmin) {
          return enviar("⚠️ Configure config.json['groupAdmin'] com o grupo administrativo.");
        }

        let idGrupoAdmin;
        try {
          idGrupoAdmin = await resolveGroupId(conn, grupoAdmin);
        } catch (error) {
          console.error("Erro ao verificar grupo administrativo do menu:", error);
          return enviar(
            "⚠️ Não foi possível verificar o grupo administrativo. Confira config.json['groupAdmin'].",
          );
        }

        if (idGrupoAdmin !== from) {
          return enviar("⛔ O comando /menu só está disponível no grupo administrativo configurado.");
        }

        return enviar(
          [
            "📋 *MENU DE COMANDOS*",
            "",
            "• /novo [link] — Cadastra uma venda e inicia o preenchimento.",
            "• /compradores — Lista seus compradores salvos; use /compradores apagar <número> para remover.",
            "• /cancelar — Cancela o preenchimento em andamento.",
            "• /olx [CPF ou link] — Consulta CPF ou produto da OLX.",
            "• /enviar [e-mails separados por vírgula] [código] — Envia e-mails.",
            "• /grupo adicionar <nome> <link-ou-ID> — Cadastra um grupo cliente; /grupo listar — Lista os grupos.",
            "• /evidencias [grupo | ver <nº>] — Lista ou reenvia evidências de entrega salvas.",
            "• /manutencao [on [motivo] | off | status] — Ativa/desativa manutenção e avisa todos os grupos.",
            "• /puxadas [link de convite] — Atualiza o grupo de consultas.",
            "• /bot [número] — Atualiza o número do bot.",
            "• /token [token] — Atualiza o token configurado.",
            "• /url [dominio] — Atualiza o urlBase no config.json.",
            "• /valor — Comando legado (atualmente não funcional).",
            "• /att — Atualiza o bot.",
            "• /menor — Comando de teste.",
            "",
            "Você também pode enviar diretamente o link de um produto da OLX para iniciar o cadastro.",
          ].join("\n"),
        );
      }

      case "evidencias":
      case "evidencia": {
        const grupoAdmin = config.groupAdmin || config.groupDestino;
        if (!grupoAdmin) {
          return enviar("⚠️ Configure config.json['groupAdmin'] com o grupo administrativo.");
        }

        let idGrupoAdmin;
        try {
          idGrupoAdmin = await resolveGroupId(conn, grupoAdmin);
        } catch (error) {
          console.error("Erro ao verificar grupo admin em /evidencias:", error);
          return enviar("⚠️ Não foi possível verificar o grupo administrativo.");
        }

        if (from !== idGrupoAdmin) {
          return enviar("⛔ O comando /evidencias só está disponível no grupo administrativo.");
        }

        const sub = argsFinais[0]?.toLowerCase();
        if (sub === "ver" || sub === "abrir") {
          const numero = argsFinais[1];
          const evidencia = buscarEvidenciaPorNumero(numero);
          if (!evidencia) {
            return enviar("⚠️ Evidência não encontrada. Use /evidencias para ver os números disponíveis.");
          }

          const caminhoArquivoEv = resolverCaminhoArquivoEvidencia(evidencia);
          if (!caminhoArquivoEv || !fs.existsSync(caminhoArquivoEv)) {
            return enviar(
              `⚠️ O arquivo da evidência #${evidencia.numero} (${evidencia.nomeArquivo || "sem nome"}) não foi encontrado no servidor.`,
            );
          }

          const buffer = fs.readFileSync(caminhoArquivoEv);
          const mime = String(evidencia.mimeType || "").toLowerCase();
          const ext = path.extname(caminhoArquivoEv).toLowerCase();
          const caption = [
            `📸 *EVIDÊNCIA #${evidencia.numero}*`,
            "",
            `📍 *Grupo:* ${evidencia.grupoNome || "Não identificado"}`,
            `📦 *Produto:* ${evidencia.produto || "Não informado"}`,
            `🔖 *Código:* ${evidencia.codigoVenda || "Não informado"}`,
            `🛒 *Comprador:* ${evidencia.comprador || "Não informado"}`,
            `🏪 *Vendedor:* ${evidencia.vendedor || "Não informado"}`,
            `👤 *Responsável:* ${evidencia.criadoPor ? `@${evidencia.responsavel}` : "Não informado"}`,
            `🕒 *Horário (SP):* ${evidencia.horarioSP || "Não informado"}`,
            `📎 *Arquivo:* ${evidencia.nomeArquivo || "Não informado"}`,
            `📨 *Enviado no momento:* ${evidencia.enviadoWhatsApp ? "Sim" : "Não"}`,
          ].join("\n");

          let messageContent;
          if (mime.startsWith("image/") || /\.(jpeg|jpg|png|gif|webp)$/i.test(ext)) {
            messageContent = { image: buffer, mimetype: mime || undefined, caption };
          } else if (mime.startsWith("video/") || /\.(mp4|mov|avi|mkv|webm)$/i.test(ext)) {
            messageContent = {
              video: buffer,
              mimetype: mime || (ext === ".mov" ? "video/quicktime" : "video/mp4"),
              caption,
            };
          } else {
            messageContent = {
              document: buffer,
              mimetype: mime || "application/octet-stream",
              fileName: evidencia.nomeArquivo || "evidencia",
              caption,
            };
          }

          if (evidencia.criadoPor && String(evidencia.criadoPor).includes("@")) {
            messageContent.mentions = [evidencia.criadoPor];
          }

          try {
            await conn.sendMessage(from, messageContent);
          } catch (erroEnvio) {
            if (!messageContent.mentions) throw erroEnvio;
            delete messageContent.mentions;
            await conn.sendMessage(from, messageContent);
          }
          return;
        }

        const todas = carregarEvidencias();
        const termoFiltro =
          sub === "grupo" ? argsFinais.slice(1).join(" ") : argsFinais.join(" ");
        const filtradas = filtrarEvidenciasPorGrupo(todas, termoFiltro);

        if (filtradas.length === 0) {
          return enviar(
            termoFiltro
              ? `Nenhuma evidência encontrada para "${termoFiltro}".`
              : "Nenhuma evidência de entrega registrada ainda.",
          );
        }

        const recentes = filtradas.slice(-15).reverse();
        const porGrupo = new Map();
        for (const item of recentes) {
          const chave = item.grupoNome || "Não identificado";
          if (!porGrupo.has(chave)) porGrupo.set(chave, []);
          porGrupo.get(chave).push(item);
        }

        const linhas = [
          `📋 *EVIDÊNCIAS DE ENTREGA* (${filtradas.length} registro${filtradas.length === 1 ? "" : "s"}${termoFiltro ? ` — filtro: "${termoFiltro}"` : ""})`,
          "",
        ];

        for (const [nomeGrupo, itens] of porGrupo.entries()) {
          linhas.push(`📍 *${nomeGrupo}* (${itens.length})`);
          for (const item of itens) {
            const resp = item.criadoPor ? `@${item.responsavel}` : "Não informado";
            const status = item.enviadoWhatsApp ? "✅" : "⚠️";
            linhas.push(
              `  #${item.numero} ${status} *${item.produto || "Não informado"}* (${item.codigoVenda || "-"})`,
            );
            linhas.push(
              `     👤 ${resp} | 🕒 ${item.horarioSP || "-"} | 📎 ${item.nomeArquivo || "-"}`,
            );
          }
          linhas.push("");
        }

        if (filtradas.length > recentes.length) {
          linhas.push(`_Mostrando as ${recentes.length} mais recentes._`);
        }
        linhas.push("Use */evidencias ver <número>* para abrir a foto/vídeo.");
        linhas.push("Use */evidencias <nome-do-grupo>* para filtrar.");

        return enviar(linhas.join("\n"));
      }

      case "manutencao": {
        const caminhoConfig = path.join(__dirname, "../../config.json");
        let configAtual = config;
        try {
          configAtual = JSON.parse(fs.readFileSync(caminhoConfig, "utf8"));
        } catch (error) {
          console.error("Erro ao ler config.json em /manutencao:", error);
        }

        const grupoAdmin = configAtual.groupAdmin || configAtual.groupDestino;
        if (!grupoAdmin) {
          return enviar("⚠️ Configure config.json['groupAdmin'] com o grupo administrativo.");
        }

        let idGrupoAdmin;
        try {
          idGrupoAdmin = await resolveGroupId(conn, grupoAdmin);
        } catch (error) {
          console.error("Erro ao verificar grupo admin em /manutencao:", error);
          return enviar("⚠️ Não foi possível verificar o grupo administrativo.");
        }

        if (from !== idGrupoAdmin) {
          return enviar("⛔ O comando /manutencao só está disponível no grupo administrativo.");
        }

        const coletarGruposAviso = async () => {
          const mapa = new Map();
          mapa.set(idGrupoAdmin, "Grupo Administrativo");

          const gruposClientes = Array.isArray(configAtual.gruposClientes)
            ? configAtual.gruposClientes
            : [];
          for (let i = 0; i < gruposClientes.length; i++) {
            const g = gruposClientes[i];
            if (!g) continue;
            const nome =
              typeof g.nome === "string" && g.nome.trim()
                ? g.nome.trim()
                : `Grupo cliente ${i + 1}`;
            let id =
              typeof g.id === "string" && /^[^@\s]+@g\.us$/.test(g.id.trim())
                ? g.id.trim()
                : null;
            if (!id && typeof g.link === "string" && g.link.trim()) {
              try {
                id = await resolveGroupId(conn, g.link.trim());
              } catch (err) {
                console.error(`Erro ao resolver grupo ${nome} para aviso de manutenção:`, err?.message || err);
              }
            }
            if (id && !mapa.has(id)) {
              mapa.set(id, nome);
            }
          }
          return Array.from(mapa.entries()).map(([id, nome]) => ({ id, nome }));
        };

        const avisarGruposMarcandoTodos = async (grupos, texto) => {
          const ok = [];
          const falhas = [];

          for (const grupo of grupos) {
            try {
              let mentions = [];
              try {
                const meta = await conn.groupMetadata(grupo.id);
                if (Array.isArray(meta?.participants)) {
                  mentions = meta.participants
                    .map((p) => p?.id)
                    .filter((id) => typeof id === "string" && id.includes("@"));
                }
              } catch (errMeta) {
                console.warn(
                  `Não foi possível obter participantes de ${grupo.nome}:`,
                  errMeta?.message || errMeta,
                );
              }

              try {
                await conn.sendMessage(
                  grupo.id,
                  mentions.length > 0 ? { text: texto, mentions } : { text: texto },
                );
              } catch (errSend) {
                if (mentions.length === 0) throw errSend;
                await conn.sendMessage(grupo.id, { text: texto });
              }
              ok.push(grupo.nome);
            } catch (err) {
              console.error(`Erro ao enviar aviso de manutenção para ${grupo.nome}:`, err?.message || err);
              falhas.push(grupo.nome);
            }
          }

          return { ok, falhas };
        };

        const acao = argsFinais[0]?.toLowerCase();

        if (!acao || acao === "status") {
          const atual = lerEstadoManutencao();
          const linhas = [
            `🛠️ *MODO MANUTENÇÃO: ${atual.ativo ? "ATIVADO 🔴" : "DESATIVADO 🟢"}*`,
          ];
          if (atual.ativo) {
            if (atual.motivo) linhas.push(`📌 *Motivo:* ${atual.motivo}`);
            if (atual.ativadoEm) linhas.push(`🕒 *Ativado em (SP):* ${atual.ativadoEm}`);
            linhas.push("", "Para liberar novamente: */manutencao off*");
          } else {
            if (atual.desativadoEm) {
              linhas.push(`🕒 *Última desativação (SP):* ${atual.desativadoEm}`);
            }
            linhas.push("", "Para ativar: */manutencao on [motivo opcional]*");
          }
          return enviar(linhas.join("\n"));
        }

        if (["on", "ativar", "ligar", "1"].includes(acao)) {
          const motivo = argsFinais.slice(1).join(" ").trim();
          const estado = ativarManutencao({ motivo, ativadoPor: userId });
          const grupos = await coletarGruposAviso();
          const motivoLinha = estado.motivo ? `\n📌 *Motivo:* ${estado.motivo}\n` : "\n";
          const textoAviso =
            `🛠️ *BOT EM MANUTENÇÃO*\n\n` +
            `O bot está temporariamente *OFF* para manutenção.` +
            `${motivoLinha}` +
            `*Por favor, NÃO utilizem os comandos até novo aviso.*\n\n` +
            `Assim que voltar ao normal, avisaremos aqui!`;

          const { ok, falhas } = await avisarGruposMarcandoTodos(grupos, textoAviso);
          const resumo = [
            "🔴 *Modo manutenção ATIVADO.* Ninguém consegue usar o bot até você enviar */manutencao off*.",
            `📣 Aviso enviado (marcando todos) para ${ok.length} grupo(s)${ok.length ? `: ${ok.join(", ")}` : ""}.`,
          ];
          if (falhas.length > 0) {
            resumo.push(`⚠️ Falhou em: ${falhas.join(", ")}.`);
          }
          return enviar(resumo.join("\n"));
        }

        if (["off", "desativar", "desligar", "0"].includes(acao)) {
          desativarManutencao();
          const grupos = await coletarGruposAviso();
          const textoVolta =
            `✅ *BOT VOLTOU AO NORMAL*\n\n` +
            `A manutenção foi concluída!\n` +
            `Os comandos já estão liberados para uso novamente.`;

          const { ok, falhas } = await avisarGruposMarcandoTodos(grupos, textoVolta);
          const resumo = [
            "🟢 *Modo manutenção DESATIVADO.* Os comandos foram liberados novamente.",
            `📣 Aviso de retorno enviado (marcando todos) para ${ok.length} grupo(s)${ok.length ? `: ${ok.join(", ")}` : ""}.`,
          ];
          if (falhas.length > 0) {
            resumo.push(`⚠️ Falhou em: ${falhas.join(", ")}.`);
          }
          return enviar(resumo.join("\n"));
        }

        return enviar(
          "Uso:\n• /manutencao on [motivo opcional]\n• /manutencao off\n• /manutencao status",
        );
      }

      case "menor":
        enviar("Maior da cu de Sp");
        break;

      case "compradores": {
        try {
          const compradores = listarCompradores(userId);
          if (argsFinais[0]?.toLowerCase() === "apagar") {
            const indice = Number(argsFinais[1]) - 1;
            if (!Number.isInteger(indice) || indice < 0) {
              return enviar("Uso: /compradores apagar <número>");
            }

            const removido = apagarComprador(userId, indice);
            if (!removido) {
              return enviar("Número inválido. Use /compradores para ver a lista.");
            }
            return enviar(`✅ Comprador removido: ${removido.nome}`);
          }

          if (compradores.length === 0) {
            return enviar("Você ainda não tem compradores salvos.");
          }
          return enviar(
            [
              "👥 *Seus compradores salvos:*",
              "",
              ...compradores.map(
                (comprador, indice) =>
                  `${indice + 1}️⃣ ${comprador.nome} — ${comprador.dataNascimento}`,
              ),
              "",
              "Para apagar um comprador, use /compradores apagar <número>.",
            ].join("\n"),
          );
        } catch (error) {
          console.error("Erro ao processar /compradores:", error);
          return enviar("⚠️ Não foi possível acessar o histórico de compradores.");
        }
      }

      case "enviar":
        // Verificar se há argumentos (emails e código do produto)
        if (argsFinais.length < 1) {
          return enviar(
            "⚠️ Uso: /email <email1,email2,email3...> [código_produto]",
          );
        }

        // Extrair emails e código do produto
        const emailsRaw = argsFinais[0].split(",").map((email) => email.trim());
        const codigoProduto = argsFinais.length > 1 ? argsFinais[1] : null;

        // Se foi informado um código, verificar se existe no JSON
        const produtoAlvoEnviar = codigoProduto
          ? dataVendas.find((p) => p.codigo === codigoProduto)
          : dataVendas[0];
        if (codigoProduto && !produtoAlvoEnviar) {
          return enviar(
            `⚠️ Código de produto "${codigoProduto}" não encontrado nos registros!`,
          );
        }
        if (!produtoAlvoEnviar) {
          return enviar("⚠️ Nenhum produto cadastrado para enviar e-mail!");
        }

        const pendenciasEnviar = validarDadosCompletosParaEnvio(
          produtoAlvoEnviar,
          { exigirEmail: false, exigirComprador: true },
        );
        if (pendenciasEnviar.length > 0) {
          return enviar(
            [
              "🚫 *ENVIO BLOQUEADO — Dados incompletos ou inválidos!*",
              "",
              ...pendenciasEnviar.map((item) => item.resumo),
              "",
              `Corrija o anúncio (${produtoAlvoEnviar.codigo || "sem código"}) antes de enviar o e-mail.`,
            ].join("\n"),
          );
        }

        // Filtrar emails válidos
        const emailsValidos = emailsRaw.filter((email) => {
          return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
        });

        if (emailsValidos.length === 0) {
          return enviar("⚠️ Nenhum e-mail válido encontrado!");
        }

        // Iniciar processo de envio
        await enviar(
          `⏳ Iniciando envio para ${emailsValidos.length} emails...`,
        );

        try {
          // Passar os emails para a função de envio em massa
          await enviarEmMassa(emailsValidos, codigoProduto);

          const expEnviar = agendarExpiracaoVenda(
            produtoAlvoEnviar.codigo,
            EXPIRACAO_24H_MS,
            "ENVIO EM MASSA (1 dia)",
          );
          const avisoExpEnviar = expEnviar
            ? `\n⏳ Link/ID será apagado automaticamente em *1 dia* (${expEnviar.horarioExpiracaoSP}).`
            : "";

          // Mensagem de sucesso
          await enviar(
            `✅ E-mails enviados com sucesso para ${emailsValidos.length} destinatários!${avisoExpEnviar}`,
          );
        } catch (error) {
          if (error?.code === "SITE_OFFLINE") {
            await enviar(error.message);
          } else {
            console.error("Erro no envio de emails:", error);
            await enviar("❌ Ocorreu um erro durante o envio dos e-mails.");
          }
        }
        break;

      case "olx":
        var toText = argsFinais.join(" ");
        if (!toText)
          return enviar("⚠️ Você não informou um CPF ou link do produto.");

        console.log({ toText });

        // Função para limpar o formato do CPF
        function limparCPF(cpf) {
          return cpf?.replace(/[^\d]/g, "");
        }

        // Verificar se é um CPF (com ou sem pontuação)
        const cpfPattern = /^\d{3}\.?\d{3}\.?\d{3}-?\d{2}$/;
        const isCPF = cpfPattern.test(toText);
        const isLink = toText.match(/\d{10}/g) !== null;

        if (!isCPF && !isLink) {
          return enviar(
            "⚠️ Formato inválido. Informe um CPF válido ou link que contenha ID do produto.",
          );
        }

        enviar("⏳ Consultando dados... Aguarde um momento.");

        try {
          const extrairDados = require("../../js/olx-cpfdados");
          let resultado;

          // Processar de acordo com o tipo de entrada (CPF ou ID)
          if (isCPF) {
            // Limpa o CPF para ficar apenas números
            const cpfLimpo = limparCPF(toText);
            // Chamar função específica para consulta de CPF
            resultado = {
              dadosFormatados: `/cpf ${cpfLimpo}`, // Este formato parece ser o que o sistema espera para CPFs
              localizacao: null, // Para CPF, não há localização
            };
          } else {
            // Caso seja um ID/link, extrair o ID de 10 dígitos e proceder como antes
            resultado = await extrairDados.buscarInfoComId(
              toText.match(/\d{10}/g)[0],
            );
          }

          if (
            (resultado && resultado.dadosFormatados.includes("Indisponível")) ||
            !resultado
          ) {
            return enviar("⚠️ Não foi possível extrair dados da consulta.");
          }

          // Grupo de origem onde enviamos o comando

          const origemGrupo = await ensureGroupJoined(conn, config.groupPuxadas);
          // Grupo de destino onde queremos receber a resposta
          const destinoGrupo = from; // Usar o grupo atual como destino

          // Enviar a mensagem para o grupo de origem (grupo de bot)
          conn
            .sendMessage(origemGrupo, {
              text: resultado.dadosFormatados,
            })
            .then((sentMsg) => {
              // Registrar que estamos aguardando uma resposta
              global.pendingResponses[origemGrupo] = {
                command: resultado.dadosFormatados,
                timestamp: Date.now(),
                targetGroup: destinoGrupo, // para onde enviar a resposta quando receber
                location: resultado.localizacao, // Adicionar localização para filtro
              };

              enviar("✅ Consulta enviada! Aguardando resposta...");

              // Timeout para limpar comandos não respondidos
              setTimeout(() => {
                if (global.pendingResponses[origemGrupo]) {
                  delete global.pendingResponses[origemGrupo];
                  return conn.sendMessage(from, {
                    text: "⌛ Tempo limite excedido para resposta da consulta.",
                  });
                }
              }, 60000); // 60 segundos de timeout
            });
        } catch (error) {
          enviar("⚠️ Ocorreu um erro ao processar sua consulta.");
          console.error("Erro ao processar consulta:", error);
        }
        break;

      case "token":
        const token = argsFinais.join(" ");
        const tokenMetaDados = JSON.parse(fs.readFileSync("./config.json"));

        if (!token) {
          return enviar("⚠️ Você não digitou o token.");
        }

        tokenMetaDados.token = token;
        enviar(
          "✅ Token atualizado com sucesso!\n\nReiniciando para aplicar as mudanças...",
        );

        fs.writeFileSync(
          "./config.json",
          JSON.stringify(tokenMetaDados, null, 2),
        );

        setTimeout(() => {
          process.exit(0);
        }, 2000);
        break;

      case "url": {
        let novaUrl = argsFinais.join(" ").trim();

        if (!novaUrl) {
          return enviar("⚠️ Use assim: /url https://seudominio.com");
        }

        // Normaliza: garante http(s) no começo e remove barra(s) do final.
        // O urlBase NAO deve terminar com "/", pois o codigo ja adiciona
        // "/..." ao usar (ex: ${config.urlBase}/dados-bancarios.html).
        if (!/^https?:\/\//i.test(novaUrl)) {
          novaUrl = "https://" + novaUrl;
        }
        novaUrl = novaUrl.replace(/\/+$/, "");

        const urlMetaDados = JSON.parse(fs.readFileSync("./config.json"));
        urlMetaDados.urlBase = novaUrl;
        fs.writeFileSync(
          "./config.json",
          JSON.stringify(urlMetaDados, null, 2),
        );

        enviar(
          `✅ urlBase atualizado para:\n${novaUrl}\n\nReiniciando para aplicar as mudanças...`,
        );

        setTimeout(() => {
          process.exit(0);
        }, 2000);
        break;
      }

      case "valor":
        const valor = argsFinais.join(" ");

        if (!token) {
          return enviar("⚠️ Você não digitou o token.");
        }

        preco.token = token;
        enviar(
          "✅ Token atualizado com sucesso!\n\nReiniciando para aplicar as mudanças...",
        );

        fs.writeFileSync("./config.json", JSON.stringify(preco, null, 2));

        setTimeout(() => {
          process.exit(0);
        }, 2000);
        break;

      case "puxadas":
        const linkGrupoPuxadas = argsFinais.join(" ");
        const idGroupPuxadasMetaDados = JSON.parse(
          fs.readFileSync("./config.json"),
        );

        if (!linkGrupoPuxadas) {
          return enviar("⚠️ Você não digitou o Link do Grupo.");
        }

        try {
          await ensureGroupJoined(conn, linkGrupoPuxadas);
        } catch (error) {
          console.error("Erro ao validar link do grupo:", error);
          return enviar(
            `⚠️ Não foi possível validar o link do grupo: ${error.message}`,
          );
        }

        idGroupPuxadasMetaDados.groupPuxadas = linkGrupoPuxadas;
        enviar(
          "✅ Link do Grupo atualizado!\n\nReiniciando para aplicar as mudanças...",
        );

        fs.writeFileSync(
          "./config.json",
          JSON.stringify(idGroupPuxadasMetaDados, null, 2),
        );

        setTimeout(() => {
          process.exit(0);
        }, 2000);
        break;

      case "bot":
        var text = argsFinais.join(" ");

        if (!text) {
          return enviar("⚠️ Você não digitou o NUMERO do BOT.");
        }

        text = text?.replace(/\D/g, "");
        if (text.length < 11)
          return enviar("⚠️ Número inválido. Deve ter pelo menos 11 dígitos.");

        configJSON.numerodobot = text + "@s.whatsapp.net";
        enviar(
          "✅ ID do BOT atualizado!\n\nReiniciando para aplicar as mudanças...",
        );

        fs.writeFileSync("./config.json", JSON.stringify(configJSON, null, 2));

        setTimeout(() => {
          process.exit(0);
        }, 2000);
        break;

      case "att": {
        enviar("Verificando atualizações do bot...");
        const { execFile } = require("child_process");
        const diretorioRepositorio = path.resolve(__dirname, "../..");
        const executarGit = (argumentos, callback) =>
          execFile(
            "git",
            argumentos,
            { cwd: diretorioRepositorio, maxBuffer: 1024 * 1024 },
            callback,
          );

        executarGit(["rev-parse", "--abbrev-ref", "HEAD"], (erroBranch, branchOutput) => {
          if (erroBranch) {
            console.error("Não foi possível identificar a branch do bot:", erroBranch);
            return enviar("⚠️ Não consegui localizar a branch do repositório do bot.");
          }

          const branch = branchOutput.trim();
          executarGit(["rev-parse", "HEAD"], (erroAntes, commitAntesOutput) => {
            if (erroAntes) {
              console.error("Não foi possível verificar o commit atual:", erroAntes);
              return enviar("⚠️ Não consegui verificar a versão atual do bot.");
            }

            executarGit(["pull", "--autostash"], (erroPull, stdout, stderr) => {
              if (erroPull) {
                const detalhe = String(stderr || erroPull.message || "Erro desconhecido")
                  .trim()
                  .replace(/https?:\/\/[^\s'"]+@/g, "https://[credenciais]@")
                  .slice(0, 1000);
                console.error("Erro ao atualizar o bot:", detalhe);
                return enviar(
                  `⚠️ Falha ao atualizar a branch *${branch}*:\n${detalhe}\n\nConfira se as alterações foram enviadas para essa mesma branch.`,
                );
              }

              executarGit(["rev-parse", "HEAD"], (erroDepois, commitDepoisOutput) => {
                if (erroDepois) {
                  console.error("Não foi possível verificar o commit após o pull:", erroDepois);
                  return enviar("⚠️ O pull terminou, mas não consegui confirmar a versão atual.");
                }

                const commitAntes = commitAntesOutput.trim();
                const commitDepois = commitDepoisOutput.trim();
                if (commitAntes === commitDepois) {
                  return enviar(
                    `O bot já está atualizado na branch *${branch}* (${commitDepois.slice(0, 7)}). O /att busca somente a branch atualmente selecionada.`,
                  );
                }

                enviar(
                  `✅ Atualização recebida da branch *${branch}*.\nCommit: ${commitAntes.slice(0, 7)} → ${commitDepois.slice(0, 7)}\n${stdout.trim()}\nReiniciando para aplicar as mudanças...`,
                );
                setTimeout(() => {
                  process.exit(0);
                }, 2000);
              });
            });
          });
        });
        break;
      }

      // case "olx":
      //   var toText = args.join(" ");
      //   if (!toText) return enviar("⚠️ Você não digitou o link do produto.");
      //   if (!toText.match(/\d{10}/g)) return enviar("⚠️ Link inválido.");

      //   console.log({ toText });
      //   enviar("⏳ Extraindo dados do produto... Aguarde um momento.");

      //   try {
      //     const extrairDados = require("../../js/olx-cpfdados");
      //     const resultado = await extrairDados.buscarInfoComId(
      //       toText.match(/\d{10}/g)[0]
      //     );

      //     if (
      //       (resultado && resultado.dadosFormatados.includes("Indisponível")) ||
      //       !resultado
      //     )
      //       return enviar("⚠️ Não foi possível extrair dados do produto.");

      //     // Grupo de origem onde enviamos o comando
      //     const origemGrupo = "120363400171925124@g.us";
      //     // Grupo de destino onde queremos receber a resposta
      //     const destinoGrupo = "120363397924256528@g.us"; // ou um ID específico para outro grupo

      //     // Enviar a mensagem para o grupo de origem
      //     conn
      //       .sendMessage(origemGrupo, {
      //         text: resultado.dadosFormatados,
      //       })
      //       .then((sentMsg) => {
      //         // Registrar que estamos aguardando uma resposta
      //         global.pendingResponses[origemGrupo] = {
      //           command: resultado.dadosFormatados,
      //           timestamp: Date.now(),
      //           targetGroup: destinoGrupo, // para onde enviar a resposta quando receber
      //         };

      //         enviar("✅ Comando enviado! Aguardando resposta...");

      //         // Opcional: definir um timeout para limpar comandos não respondidos
      //         setTimeout(() => {
      //           if (global.pendingResponses[origemGrupo]) {
      //             delete global.pendingResponses[origemGrupo];
      //             return conn.sendMessage(from, {
      //               text: "Tempo limite excedido para resposta do comando.",
      //             });
      //           }
      //         }, 60000); // 30 segundos de timeout
      //       });
      //   } catch (error) {
      //     enviar("⚠️ Ocorreu um erro ao extrair dados do produto.");
      //     console.error("Erro ao extrair dados do produto:", error);
      //   }
      //   break;

      case "novo":
        // Verificar se há link no comando
        const linkPassado = argsFinais.length > 0 ? argsFinais.join(" ") : null;

        const novoItem = {
          codigo: gerarCodigo(),
          linkProduto: linkPassado || "",
          produto: "",
          valor: 0,
          comprador: "",
          email: "",
          plataforma: "",
          vendedor: {
            nome: "",
            localizacao: "",
            avaliacao: 0,
            produtosVendidos: 0,
          },
          imagem: [],
          criadoPor: userId,
          grupoOrigem: from,
        };
        dataVendas.push(novoItem);

        salvarDados();

        // const mensagem = `✅ Novo item criado com sucesso!\nCódigo: ${novoItem.codigo}\n\nVamos preencher os dados do produto. Responda as perguntas a seguir:`;

        // await enviar(mensagem);

        return iniciarPerguntas(novoItem.codigo, linkPassado);
        break;

      case "cancelar":
        if (usuarioEditando || usuarioNoFluxoEmail) {
          delete global.produtosEmEdicao[userId];
          delete global.fluxoEnvioEmail[userId];
          enviar("❌ Edição cancelada!");
        } else {
          enviar("Não há nenhuma edição em andamento.");
        }
        break;

      case "eval":
        try {
          (async () => {
            try {
              const code = budy.slice(5); // pega o código do usuário
              eval(code); // executa diretamente
            } catch (err) {
              enviar("Erro ao executar o código:\n" + err.toString());
            }
          })();
        } catch (err) {
          enviar(err.toString());
        }
        break;

      case "bash":
        var { exec } = require("child_process");
        var text = args.join(" ");
        exec(text, (erro, stdoutk) => {
          if (erro) return enviar(`Ocorreu um erro, ${erro}`);
          if (stdoutk) {
            return enviar(stdoutk.trim());
          }
        });
        break;

      default:
        break;
    }
  } catch (error) {
    console.error("Erro ao processar mensagem:", error);
  }
};

// Função para verificar se a mensagem atual é uma resposta a algum comando pendente
async function checkIfResponseToCommand(conn, message, budy) {
  try {
    const groupId = message.key.remoteJid;

    // Verificar se este grupo tem comandos aguardando resposta
    if (!global.pendingResponses[groupId]) return;

    // Logs para depuração
    console.log("✓ Verificando resposta em grupo com comando pendente");
    console.log("→ De:", message.key.participant || "desconhecido");
    console.log("→ Texto recebido:", budy.substring(0, 50) + "...");

    // ID do bot que responde às consultas
    const botId = config.numerodobot;

    // Verificar se é mensagem do bot
    //  const isBotMessage = message.key.participantAlt === botId;
    const isBotMessage = message.key.remoteJid === botId;

    // Verificar se o conteúdo parece ser uma resposta de consulta
    const isQueryResponse =
      budy.includes("Resultado da sua consulta") ||
      budy.includes("☞") ||
      budy.match(/CPF:\s*[\d.\-]+/i) ||
      budy.includes("Dados não encontrados") ||
      budy.includes("Você está consultando muito rápido");

    console.log("→ É mensagem do bot?", isBotMessage);
    console.log("→ Parece resposta de consulta?", isQueryResponse);

    //  if (isBotMessage && isQueryResponse) {
    if (isQueryResponse) {
      console.log("✓ Mensagem identificada como resposta de consulta do bot", {
        message,
      });
      const pendingCommand = global.pendingResponses[groupId];

      if (pendingCommand && pendingCommand.targetGroup) {
        console.log("✓ Encontrou comando pendente, processando resposta");

        function limparTexto(txt) {
          return txt
            ?.replace(/[\u200e\u200f\u00a0\r]/g, "")
            ?.replace(/[ \t]+\n/g, "\n")
            ?.replace(/\n{2,}/g, "\n\n")
            .trim();
        }

        const texto = limparTexto(budy);

        // Casos de erro
        if (budy.includes("Você está consultando muito rápido")) {
          console.log("⚠️ Consulta muito rápida detectada");
          conn.sendMessage(pendingCommand.targetGroup, {
            text: "⚠️ Você está consultando muito rápido. Por favor, aguarde alguns minutos e tente novamente.",
          });
          delete global.pendingResponses[groupId];
          return;
        }

        if (
          budy.includes(
            "Para consultar utilizando o /nome3 é necessário você especificar alguns digitos do cpf",
          )
        ) {
          console.log("⚠️ Consulta inválida detectada");
          conn.sendMessage(pendingCommand.targetGroup, {
            text: "⚠️ Consulta não realizada!\n\nO link enviado contém um nome incorreto ou mal formatado nos dados do bico.",
          });
          delete global.pendingResponses[groupId];
          return;
        }

        // Quando há lista de pessoas
        if (budy.includes("PESSOAS ENCONTRADAS:")) {
          console.log("✓ Detectada lista de pessoas encontradas na consulta");

          const linhas = texto.split("\n");
          const pessoasLinhas = linhas.filter((linha) =>
            linha.trim().match(/^\d+\s*->\s*[\d.\-]+\s*\|/),
          );

          console.log(`✓ Encontradas ${pessoasLinhas.length} pessoas na lista`);

          if (pessoasLinhas.length > 0) {
            let pessoasInfo = [];

            pessoasLinhas.forEach((linha) => {
              const match = linha.match(
                /\d+\s*->\s*([\d.\-]+)\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)/,
              );

              if (match) {
                const cpf = match[1].trim();
                const nome = match[2].trim();
                const dadosIdade = match[3].trim();
                const local = match[4].trim();

                pessoasInfo.push({
                  cpf,
                  nome,
                  dadosIdade,
                  local,
                });
              }
            });

            // Filtrar pela localização se disponível
            if (pendingCommand.location) {
              // Função para normalizar texto (remover acentos e converter para maiúsculas)
              const normalizar = (texto) => {
                return texto
                  .normalize("NFD")
                  .replace(/[\u0300-\u036f]/gi, "")
                  .toUpperCase()
                  .trim();
              };

              // Extrair estado (após " - ")
              const estadoProduto = normalizar(
                pendingCommand.location.split(" - ").pop(),
              );

              // Extrair cidade (antes de " - ", remove tudo após a última vírgula)
              const localidadeProduto = normalizar(
                pendingCommand.location.split(" - ")[0].split(",").pop(),
              );

              console.log(
                `→ Filtrando por Cidade: ${localidadeProduto}, Estado: ${estadoProduto}`,
              );

              pessoasInfo = pessoasInfo.filter((pessoa) => {
                const pessoaCidade = normalizar(pessoa.local.split("/")[0]); // Extrair cidade normalizada
                const pessoaEstado = normalizar(pessoa.local.split("/")[1]); // Extrair estado normalizado

                // Filtrar por estado exato e cidade correspondentes
                return (
                  pessoaEstado === estadoProduto &&
                  pessoaCidade === localidadeProduto
                );
              });

              console.log(
                `✓ Filtradas ${pessoasInfo.length} pessoas para ${localidadeProduto}/${estadoProduto}`,
              );
            }

            if (pessoasInfo.length === 0) {
              conn.sendMessage(pendingCommand.targetGroup, {
                text: "⚠️ Nenhuma pessoa encontrada na localização do produto.",
              });
              delete global.pendingResponses[groupId];
              return;
            }

            const respostaPessoas = pessoasInfo
              .map((pessoa, index) => {
                return `Pessoa ${index + 1}:
CPF: ${pessoa.cpf}
Nome: ${pessoa.nome}
${pessoa.dadosIdade}
Localização: ${pessoa.local}
`;
              })
              .join("\n-----------------\n");

            const mensagemFinal = `🔍 PESSOAS ENCONTRADAS (${pessoasInfo.length}):
    
${respostaPessoas}

⚠️ Use o comando /olx novamente com o CPF desejado para consultar detalhes completos.`;

            conn
              .sendMessage(pendingCommand.targetGroup, { text: mensagemFinal })
              .then(() => {
                console.log("✅ Lista de pessoas enviada com sucesso!");
                delete global.pendingResponses[groupId];
                console.log(
                  "✅ Resposta processada e comando pendente removido!",
                );
              })
              .catch((err) => {
                console.error(
                  "❌ Erro ao enviar lista de pessoas:",
                  err.message,
                );
              });

            return;
          }
        } else {
          // 🔹 Correção principal: extração tolerante de CPF e Nome
          const cpfMatch = texto.match(
            /\*?\s*CPF\s*\*?\s*[:\-]?\s*([0-9.\-]+(?:\s*\([A-Z]{2}\))?)/i,
          );
          const nomeMatch = texto.match(
            /\*?\s*NOME\s*\*?\s*[:\-]?\s*([A-Za-zÀ-ÿ\s]+)/i,
          );

          const cpf = cpfMatch ? cpfMatch[1].trim() : "Não encontrado";
          const nome = nomeMatch ? nomeMatch[1].trim() : "Não encontrado";

          console.log(`✓ Dados extraídos: CPF=${cpf}, Nome=${nome}`);

          // 2. Extrair números de telefone
          const numerosRaw =
            texto.match(/\(\d{2}\)\d{4,5}-\d{4}(?:\s*-\s*[^-\n]*)*/gi) || [];

          console.log(`✓ Números encontrados: ${numerosRaw.length}`);

          const numerosWhatsapp = [];
          const numerosNormais = [];

          numerosRaw.forEach((numero, index) => {
            const isWhatsapp = /whatsapp/i.test(numero);
            const prefixo = index === 0 ? "★ " : "   ";
            const item = `${prefixo}${numero.trim()}`;
            if (isWhatsapp) numerosWhatsapp.push(item);
            else numerosNormais.push(item);
          });

          // 3. Extrair e-mails
          const emailsRaw = texto.match(/[\w.+-]+@[\w.-]+\.\w+/g) || [];
          const emailsFormatados = emailsRaw.map((email) => `   ${email}`);

          console.log(`✓ E-mails encontrados: ${emailsRaw.length}`);

          // 4. Montar resposta
          const resposta = `CPF: ${cpf}
Nome: ${nome}

- ✅ NÚMEROS COM WHATSAPP (${numerosWhatsapp.length}):
${
  numerosWhatsapp.length > 0
    ? numerosWhatsapp.join("\n")
    : "   Nenhum encontrado"
}

- 📞 NÚMEROS SEM WHATSAPP (${numerosNormais.length}):
${
  numerosNormais.length > 0 ? numerosNormais.join("\n") : "   Nenhum encontrado"
}

- ✉️ E-MAILS (${emailsFormatados.length}):
${
  emailsFormatados.length > 0
    ? emailsFormatados.join("\n")
    : "   Nenhum encontrado"
}
`.trim();

          console.log("→ Enviando resposta para:", pendingCommand.targetGroup);

          conn
            .sendMessage(pendingCommand.targetGroup, { text: resposta })
            .then(() => {
              // const listaLimpa = emailsFormatados
              //   .map((e) => e.trim())
              //   .join(",");
              // conn.sendMessage(pendingCommand.targetGroup, {
              //   text: `/enviar ${listaLimpa} CODIGO`,
              // });

              console.log("✅ Resposta enviada com sucesso!");
            })
            .catch((err) => {
              console.error("❌ Erro ao enviar resposta:", err.message);
            });

          delete global.pendingResponses[groupId];
          console.log("✅ Resposta processada e comando pendente removido!");
        }
      }
    }
  } catch (error) {
    console.error("❌ Erro ao verificar resposta de comando:", error);
    console.error("→ Stack trace:", error.stack);

    const pendingCommand = global.pendingResponses?.[message.key.remoteJid];
    if (pendingCommand) {
      console.error(
        "→ Havia um comando pendente para:",
        pendingCommand.targetGroup,
      );
    }
  }
}
