const fs = require("fs");
const path = require("path");
const configPath = path.join(__dirname, "../config.json");

function getInviteCode(groupLink) {
  let url;

  try {
    url = new URL(groupLink);
  } catch {
    throw new Error("Link de convite do WhatsApp inválido.");
  }

  if (url.protocol !== "https:" || url.hostname !== "chat.whatsapp.com") {
    throw new Error("Use um link de convite do WhatsApp: https://chat.whatsapp.com/...");
  }

  const match = url.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/);
  if (!match) {
    throw new Error("Link de convite do WhatsApp inválido.");
  }

  return match[1];
}

async function resolveGroupId(conn, groupIdOrLink) {
  if (typeof groupIdOrLink !== "string" || !groupIdOrLink.trim()) {
    throw new Error("O grupo do WhatsApp não foi configurado.");
  }

  const value = groupIdOrLink.trim();
  if (/^[^@\s]+@g\.us$/.test(value)) {
    return value;
  }

  const inviteCode = getInviteCode(value);
  const group = await conn.groupGetInviteInfo(inviteCode);

  if (!group || typeof group.id !== "string" || !group.id.endsWith("@g.us")) {
    throw new Error("Não foi possível obter o ID do grupo pelo link de convite.");
  }

  return group.id;
}

async function ensureGroupJoined(conn, groupIdOrLink) {
  const isInviteLink =
    typeof groupIdOrLink === "string" &&
    groupIdOrLink.trim().startsWith("https://");
  const groupId = await resolveGroupId(conn, groupIdOrLink);
  const participatingGroups = await conn.groupFetchAllParticipating();

  if (participatingGroups[groupId]) {
    return groupId;
  }

  if (!isInviteLink) {
    throw new Error(
      `O bot não está no grupo ${groupId}. Configure o link de convite para permitir a entrada automática.`,
    );
  }

  const inviteCode = getInviteCode(groupIdOrLink.trim());
  const joinedGroupId = await conn.groupAcceptInvite(inviteCode);

  if (joinedGroupId !== groupId) {
    throw new Error(
      "O WhatsApp não confirmou a entrada no grupo. Verifique se o convite ainda é válido e se o grupo não exige aprovação.",
    );
  }

  return groupId;
}

async function resolverESalvarGrupoAdmin(conn) {
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const grupoAdmin = config.groupAdmin || config.groupDestino;

  if (!grupoAdmin) {
    throw new Error("Configure config.json['groupAdmin'] com o ID ou link do grupo administrativo.");
  }

  const groupId = await ensureGroupJoined(conn, grupoAdmin);

  if (config.groupAdmin !== groupId) {
    config.groupAdmin = groupId;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    console.log("💾 ID do grupo administrativo salvo no config.json");
  }

  return groupId;
}

async function resolverESalvarGruposClientes(conn) {
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const gruposClientes = Array.isArray(config.gruposClientes)
    ? config.gruposClientes
    : [];
  let alterou = false;
  const gruposResolvidos = [];

  for (let i = 0; i < gruposClientes.length; i++) {
    const grupo = gruposClientes[i];
    const idValido = /^[^@\s]+@g\.us$/.test(grupo?.id || "");
    const destino = idValido ? grupo.id : grupo?.link;

    if (!destino) {
      console.error(
        `Grupo cliente ${i + 1} sem link ou ID válido em config.json['gruposClientes'].`,
      );
      continue;
    }

    try {
      const groupId = await ensureGroupJoined(conn, destino);
      if (grupo.id !== groupId) {
        grupo.id = groupId;
        alterou = true;
      }
      gruposResolvidos.push({
        id: groupId,
        nome:
          typeof grupo.nome === "string" && grupo.nome.trim()
            ? grupo.nome.trim()
            : `Grupo cliente ${i + 1}`,
      });
    } catch (error) {
      console.error(
        `Erro ao resolver grupo cliente ${grupo.nome || i + 1}:`,
        error.message,
      );
    }
  }

  if (alterou) {
    config.gruposClientes = gruposClientes;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    console.log("💾 IDs dos grupos clientes salvos no config.json");
  }

  return gruposResolvidos;
}

module.exports = {
  getInviteCode,
  resolveGroupId,
  ensureGroupJoined,
  resolverESalvarGrupoAdmin,
  resolverESalvarGruposClientes,
};
