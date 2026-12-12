(() => {
  const config = window.CHEMK_SUPABASE_CONFIG;
  const matchmakingRoomCode = "MATCH2";
  const matchmakingChannelName = `chemk-room-${matchmakingRoomCode}`;
  let client = null;
  let channel = null;
  let playerId = null;
  let playerNickname = "Игрок";
  let playerJoinedAt = null;
  let playerTeam = null;
  const stateListeners = new Set();
  const hitListeners = new Set();
  const shotListeners = new Set();
  const matchStateListeners = new Set();
  const playerStates = new Map();
  let matchState = null;
  let outgoingMatchId = null;
  let outgoingMatchSequence = 0;

  function getClient() {
    if (!config || !config.url || !config.publishableKey) {
      throw new Error("Не настроено подключение Supabase.");
    }
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      throw new Error("Библиотека Supabase не загрузилась. Проверьте подключение к интернету.");
    }
    if (!client) client = window.supabase.createClient(config.url, config.publishableKey);
    return client;
  }

  function currentPlayers() {
    if (!channel) return [];
    const players = Object.entries(channel.presenceState()).map(([id, entries]) => {
      const presence = entries[0] || {};
      const team = presence.team === "terrorists" || presence.team === "specnaz" ? presence.team : null;
      return {
        id,
        nickname: String(presence.nickname || "Игрок").slice(0, 16),
        team,
        joinedAt: String(presence.joinedAt || "")
      };
    });
    players.sort((a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.id.localeCompare(b.id));
    return players.map((player, index) => ({
      ...player,
      suggestedTeam: index % 2 === 0 ? "terrorists" : "specnaz"
    }));
  }

  function notifyPlayers() {
    const players = currentPlayers();
    window.dispatchEvent(new CustomEvent("chemk-online-players", { detail: players }));
  }

  function getMatchHostId() {
    const players = currentPlayers();
    if (playerId && !players.some(player => player.id === playerId)) {
      players.push({ id: playerId, nickname: playerNickname, team: playerTeam, joinedAt: playerJoinedAt || "" });
      players.sort((a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.id.localeCompare(b.id));
    } else if (playerId && playerTeam) {
      const self = players.find(player => player.id === playerId);
      if (self) self.team = playerTeam;
    }
    if (matchState && players.some(player => player.id === matchState.hostId)) return matchState.hostId;
    const assignedPlayers = players.filter(player => player.team);
    return (assignedPlayers.length ? assignedPlayers : players)[0]?.id || null;
  }

  function notifyMatchState(state) {
    matchState = state;
    matchStateListeners.forEach(listener => listener({ ...state }));
  }

  async function sendMatchState(state) {
    if (!channel || !playerId) throw new Error("Сначала подключитесь к онлайн-матчу.");
    if (getMatchHostId() !== playerId) throw new Error("Только ведущий матча может синхронизировать его состояние.");
    if (!state || typeof state.matchId !== "string" || !Number.isFinite(state.remainingMs) || state.remainingMs < 0) {
      throw new Error("Передано некорректное состояние онлайн-матча.");
    }
    if (outgoingMatchId !== state.matchId) {
      outgoingMatchId = state.matchId;
      outgoingMatchSequence = matchState && matchState.matchId === state.matchId ? (matchState.sequence || 0) : 0;
    }
    outgoingMatchSequence = Math.max(outgoingMatchSequence, matchState && matchState.matchId === state.matchId ? (matchState.sequence || 0) : 0) + 1;
    const sequence = outgoingMatchSequence;
    const payload = { ...state, hostId: playerId, sequence };
    const status = await channel.send({ type: "broadcast", event: "match", payload });
    if (status !== "ok") throw new Error(`Не удалось синхронизировать состояние матча: ${status}`);
    notifyMatchState(payload);
    return { ...payload };
  }

  function receiveMatchState(payload) {
    if (!payload || typeof payload.matchId !== "string" || !Number.isFinite(payload.remainingMs) || payload.remainingMs < 0) return;
    if (payload.hostId !== getMatchHostId()) return;
    if (matchState && matchState.matchId === payload.matchId && Number(payload.sequence) <= Number(matchState.sequence)) return;
    notifyMatchState({ ...payload });
  }

  async function quickMatch(nickname) {
    if (channel) await disconnect();
    playerNickname = String(nickname || "").trim().slice(0, 16) || "Игрок";
    playerJoinedAt = new Date().toISOString();
    playerTeam = null;
    const realtime = getClient();
    playerId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    channel = realtime.channel(matchmakingChannelName, {
      config: { broadcast: { self: false }, presence: { key: playerId }, private: false }
    });
    const joiningChannel = channel;
    joiningChannel
      .on("presence", { event: "sync" }, notifyPlayers)
      .on("presence", { event: "join" }, notifyPlayers)
      .on("presence", { event: "leave" }, notifyPlayers)
      .on("broadcast", { event: "state" }, ({ payload }) => {
        if (!payload || payload.id === playerId) return;
        playerStates.set(payload.id, payload);
        stateListeners.forEach(listener => listener(payload));
      })
      .on("broadcast", { event: "hit" }, ({ payload }) => {
        if (payload) hitListeners.forEach(listener => listener(payload));
      })
      .on("broadcast", { event: "shot" }, ({ payload }) => {
        if (payload) shotListeners.forEach(listener => listener(payload));
      })
      .on("broadcast", { event: "match" }, ({ payload }) => {
        receiveMatchState(payload);
      });

    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Не удалось найти матч за 12 секунд.")), 12000);
        joiningChannel.subscribe(async status => {
          if (status === "SUBSCRIBED") {
            clearTimeout(timeout);
            if (channel !== joiningChannel) {
              reject(new Error("Подключение к матчу было отменено."));
              return;
            }
            try {
              const existingPlayers = currentPlayers();
              if (existingPlayers.length >= 8) {
                await disconnect();
                reject(new Error("Матч заполнен (максимум 8 игроков)."));
                return;
              }
              await joiningChannel.track({ nickname: playerNickname, joinedAt: playerJoinedAt, team: playerTeam });
              notifyPlayers();
              resolve();
            } catch (error) {
              clearTimeout(timeout);
              reject(error);
            }
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            clearTimeout(timeout);
            reject(new Error(`Соединение с матчем не удалось: ${status}`));
          }
        });
      });
    } catch (error) {
      if (channel === joiningChannel) {
        try {
          await disconnect();
        } catch (cleanupError) {
          console.error("Не удалось очистить подключение к матчу", cleanupError);
        }
      }
      throw error;
    }
    return { id: playerId, roomCode: matchmakingRoomCode, team: playerTeam };
  }

  async function setTeam(team) {
    if (!channel || !playerId) throw new Error("Сначала подключитесь к онлайн-матчу.");
    if (team !== "terrorists" && team !== "specnaz") throw new Error("Выберите доступную команду.");
    const teamSize = currentPlayers().filter(player => player.id !== playerId && (player.team || player.suggestedTeam) === team).length;
    if (teamSize >= 4) throw new Error("В этой команде уже 4 игрока.");
    const status = await channel.track({ nickname: playerNickname, joinedAt: playerJoinedAt, team });
    if (status !== "ok") throw new Error(`Не удалось выбрать команду: ${status}`);
    playerTeam = team;
    notifyPlayers();
    return team;
  }

  async function send(event, payload) {
    if (!channel) return;
    const status = await channel.send({ type: "broadcast", event, payload });
    if (status !== "ok") throw new Error(`Не удалось отправить данные в матч: ${status}`);
  }

  async function disconnect() {
    if (channel) {
      const oldChannel = channel;
      channel = null;
      await getClient().removeChannel(oldChannel);
    }
    playerStates.clear();
    matchState = null;
    outgoingMatchId = null;
    outgoingMatchSequence = 0;
    notifyPlayers();
    playerId = null;
    playerNickname = "Игрок";
    playerJoinedAt = null;
    playerTeam = null;
  }

  window.ChemkOnline = Object.freeze({
    quickMatch,
    setTeam,
    disconnect,
    get id() { return playerId; },
    get roomCode() { return matchmakingRoomCode; },
    get team() { return playerTeam; },
    get players() { return currentPlayers(); },
    get playerStates() { return playerStates; },
    sendState: payload => send("state", { ...payload, id: playerId }),
    sendHit: payload => send("hit", payload),
    sendShot: payload => send("shot", { ...payload, id: playerId }),
    sendMatchState,
    onState: listener => { stateListeners.add(listener); return () => stateListeners.delete(listener); },
    onHit: listener => { hitListeners.add(listener); return () => hitListeners.delete(listener); },
    onShot: listener => { shotListeners.add(listener); return () => shotListeners.delete(listener); },
    onMatchState: listener => { matchStateListeners.add(listener); return () => matchStateListeners.delete(listener); },
    get isMatchHost() { return Boolean(playerId) && getMatchHostId() === playerId; },
    get matchState() { return matchState ? { ...matchState } : null; }
  });

})();
