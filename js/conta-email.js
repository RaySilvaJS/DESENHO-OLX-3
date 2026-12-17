const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");

const arquivoConta = path.join(__dirname, "../data/email-conta.json");

const contaPadrao = {
  user: "olxpay@olxnoreply.com",
  pass: "fwan xjtw wwiq lepe",
  nomeRemetente: "Equipe OLX Pay",
  smtpHost: "smtp.gmail.com",
  smtpPort: 465,
  imapHost: "imap.gmail.com",
  imapPort: 993,
};

function carregarContaEmail() {
  try {
    const salva = JSON.parse(fs.readFileSync(arquivoConta, "utf8"));
    return { ...contaPadrao, ...salva };
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("Erro ao ler a conta de e-mail:", error);
    }
    return { ...contaPadrao };
  }
}

function salvarContaEmail(parcial) {
  const conta = { ...carregarContaEmail(), ...parcial };
  fs.mkdirSync(path.dirname(arquivoConta), { recursive: true });
  fs.writeFileSync(arquivoConta, JSON.stringify(conta, null, 2));
  return conta;
}

function criarTransporter(conta = carregarContaEmail()) {
  return nodemailer.createTransport({
    host: conta.smtpHost,
    port: conta.smtpPort,
    secure: Number(conta.smtpPort) === 465,
    auth: {
      user: conta.user,
      pass: conta.pass,
    },
  });
}

let transporter = criarTransporter();

function obterTransporter() {
  return transporter;
}

function aplicarContaEmail(parcial) {
  const conta = salvarContaEmail(parcial);
  transporter = criarTransporter(conta);
  return conta;
}

function enderecoRemetente(conta = carregarContaEmail()) {
  const nome = String(conta.nomeRemetente || "Equipe OLX Pay").replace(/"/g, "");
  return `"${nome}" <${conta.user}>`;
}

module.exports = {
  carregarContaEmail,
  aplicarContaEmail,
  obterTransporter,
  enderecoRemetente,
};
