const $ = (selector, parent = document) => parent.querySelector(selector);
const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
const STORE_PREFIX = 'sidequest-user-data-v5:';
const cloudConfig = window.SIDEQUEST_CONFIG || {};
let cloudClient = null;
let cloudConfigError = '';
try {
  if (window.supabase?.createClient && cloudConfig.url && cloudConfig.publishableKey) cloudClient = window.supabase.createClient(cloudConfig.url, cloudConfig.publishableKey);
} catch (error) { cloudConfigError = error.message; }
const defaultState = {
  profile: null,
  authenticated: false,
  servers: [],
  friends: [],
  dmMessages: {},
  parties: []
};

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function loadState(email) {
  try { return { ...clone(defaultState), ...JSON.parse(localStorage.getItem(`${STORE_PREFIX}${email}`) || '{}'), profile: null, authenticated: false }; }
  catch { return clone(defaultState); }
}
let state = clone(defaultState);
let storageKey = '';
let currentServerId = null;
let currentChannelId = 'lobby';
let currentPage = 'home';
let activeDMUsername = null;
let cloudUserId = null;
let cloudSaveTimer = null;
let liveMessageChannel = null;
let liveMessageServerId = null;
let liveDMChannel = null;
let activeDMProfileId = null;
let livePartyChannel = null;

function saveState() {
  if (!storageKey) return;
  const persisted = { ...state }; delete persisted.profile; delete persisted.authenticated;
  try { localStorage.setItem(storageKey, JSON.stringify(persisted)); }
  catch { /* Local browser storage may be unavailable. */ }
  if (cloudClient && cloudUserId) {
    window.clearTimeout(cloudSaveTimer);
    cloudSaveTimer = window.setTimeout(async () => {
      const accountData = { ...persisted }; delete accountData.servers; delete accountData.friends; delete accountData.communityServers; delete accountData.dmMessages; delete accountData.parties;
      const { error } = await cloudClient.from('account_state').upsert({ user_id: cloudUserId, state: accountData, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
      if (error) showToast(`Cloud save failed: ${error.message}`);
      syncManagedServers().catch(syncError => showToast(`Server sync failed: ${syncError.message}`));
    }, 450);
  }
}

function cloudServerData(server) {
  const data = clone(server);
  delete data.ownerId;
  for (const category of data.categories || []) for (const channel of category.channels || []) channel.messages = [];
  return data;
}

async function syncManagedServers() {
  for (const server of state.servers) {
    const role = currentRole(server);
    if (!['Owner', 'Admin', 'Moderator'].includes(role)) continue;
    const { error } = await cloudClient.from('server_data').upsert({ id: server.id, owner_id: server.ownerId || cloudUserId, data: cloudServerData(server), is_public: Boolean(server.isPublic), updated_at: new Date().toISOString() }, { onConflict: 'id' });
    if (error) throw error;
    if (role === 'Owner' && (server.ownerId || cloudUserId) === cloudUserId) {
      const membership = await cloudClient.from('server_members').upsert({ server_id: server.id, user_id: cloudUserId, role: 'Owner' }, { onConflict: 'server_id,user_id' });
      if (membership.error) throw membership.error;
      if (server.isPublic) {
        const listing = await cloudClient.from('community_listings').upsert({ server_id: server.id, owner_id: cloudUserId, name: server.name, short: server.short || initialsFor(server.name), game: server.game || 'Gaming server', description: server.description || '', member_count: server.members.length, updated_at: new Date().toISOString() }, { onConflict: 'server_id' });
        if (listing.error) throw listing.error;
      } else {
        const listing = await cloudClient.from('community_listings').delete().eq('server_id', server.id);
        if (listing.error) throw listing.error;
      }
    }
  }
}
function escapeHtml(value) { return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]); }
function initialsFor(value) { return String(value || 'Player').split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase() || 'P'; }
function slugify(value) { return String(value).toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || `room-${Date.now().toString(36)}`; }
function getServer() { return state.servers.find(server => server.id === currentServerId) || state.servers[0]; }
function getChannels(server = getServer()) { return (server?.categories || []).flatMap(category => category.channels.map(channel => ({ ...channel, kind: channel.kind || (category.type === 'voice' ? 'voice' : 'text'), categoryType: category.type, categoryName: category.name }))); }
function getChannel() { return getChannels().find(channel => channel.id === currentChannelId); }
function getFriend(username) { return state.friends.find(friend => friend.username === username); }
function currentRole(server = getServer()) { return server?.members.find(member => member.username === state.profile?.username)?.role || 'Member'; }
function canManageChannels(server = getServer()) { return ['Owner', 'Admin', 'Moderator'].includes(currentRole(server)); }
function showToast(message) {
  const toast = document.createElement('div'); toast.className = 'toast'; toast.innerHTML = `<span class="toast-dot"></span>${escapeHtml(message)}`;
  $('#toastRegion').append(toast); window.setTimeout(() => toast.remove(), 2600);
}
function renderAuth() {
  const authenticated = Boolean(state.authenticated && state.profile);
  $('#emailScreen').hidden = authenticated;
  $('#appShell').hidden = !authenticated;
  if (authenticated) renderApp();
}

function setAuthStatus(message, isError = false) {
  const status = $('#authStatus'); status.textContent = message; status.classList.toggle('error-text', isError);
}

function showLaunchNotice(title, message) {
  $('#launchNoticeTitle').textContent = title;
  $('#launchNoticeCopy').textContent = message;
  $('#launchNotice').hidden = false;
}

function setSignInEnabled(enabled) {
  $('#emailForm').querySelectorAll('input, button').forEach(control => { control.disabled = !enabled; });
  $('[data-action="open-signup"]').disabled = !enabled;
}

function openAuthModal(title, content) {
  $('#authDialogTitle').textContent = title; $('#authDialogBody').innerHTML = content; $('#authDialog').showModal();
}

function verificationForm(email, purpose, details = {}) {
  const fields = purpose === 'signup' ? `<input type="hidden" name="displayName" value="${escapeHtml(details.displayName)}"><input type="hidden" name="username" value="${escapeHtml(details.username)}"><input type="hidden" name="bio" value="${escapeHtml(details.bio || '')}">` : '';
  openAuthModal('Check your email', `<p class="modal-copy">We sent a one-time code to <strong>${escapeHtml(email)}</strong>. Enter the latest code from your email.</p><form class="modal-form" id="verifyCodeForm"><input type="hidden" name="email" value="${escapeHtml(email)}"><input type="hidden" name="purpose" value="${purpose}">${fields}<label>Email code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="000000" required autofocus></label><div class="auth-inline-error" id="verifyError"></div><button class="modal-submit" type="submit">Verify and ${purpose === 'signup' ? 'create account' : 'sign in'}</button></form><button class="resend-link" data-resend-email="${escapeHtml(email)}" data-resend-purpose="${purpose}">Send a new code</button>`);
}

async function activateUser(user) {
  const metadata = user.user_metadata || {};
  const candidateUsername = String(metadata.username || user.email.split('@')[0]).toLowerCase().replace(/[^a-z0-9_.]/g, '').slice(0, 20);
  let fallbackUsername = candidateUsername.length >= 3 ? candidateUsername : `player${String(user.id).replace(/-/g, '').slice(0, 8)}`;
  let { data: profile, error: profileError } = await cloudClient.from('profiles').select('id, username, display_name, bio').eq('id', user.id).maybeSingle();
  if (profileError) throw profileError;
  if (!profile) {
    let result = await cloudClient.from('profiles').upsert({ id: user.id, username: fallbackUsername, display_name: metadata.display_name || fallbackUsername, bio: metadata.bio || '' }, { onConflict: 'id' }).select('id, username, display_name, bio').single();
    if (result.error?.code === '23505') {
      fallbackUsername = `player${String(user.id).replace(/-/g, '').slice(0, 8)}`;
      result = await cloudClient.from('profiles').upsert({ id: user.id, username: fallbackUsername, display_name: metadata.display_name || fallbackUsername, bio: metadata.bio || '' }, { onConflict: 'id' }).select('id, username, display_name, bio').single();
    }
    if (result.error) throw result.error;
    profile = result.data;
  }
  const { data: saved, error: stateError } = await cloudClient.from('account_state').select('state').eq('user_id', user.id).maybeSingle();
  if (stateError) throw stateError;
  storageKey = `${STORE_PREFIX}${user.id}`;
  cloudUserId = user.id;
  state = { ...clone(defaultState), ...loadState(user.id), ...(saved?.state || {}) };
  state.dmMessages = {};
  state.profile = { id: user.id, email: user.email, username: profile.username, name: profile.display_name, bio: profile.bio || '' };
  state.friends = await loadCloudFriends(user.id);
  state.parties = await loadCloudParties();
  state.servers = await loadCloudServers(user.id);
  state.communityServers = await loadCommunityServers();
  const params = new URLSearchParams(location.search);
  let inviteError = '';
  const linkedServerId = params.get('server');
  let linkedServer = state.servers.find(server => server.id === linkedServerId);
  if (!linkedServer && linkedServerId && state.communityServers.some(server => server.id === linkedServerId)) {
    try {
      const { error } = await cloudClient.rpc('join_public_server', { target_server_id: linkedServerId });
      if (error) throw error;
      const { data, error: serverError } = await cloudClient.from('server_data').select('id, owner_id, is_public, data').eq('id', linkedServerId).single();
      if (serverError) throw serverError;
      linkedServer = { ...data.data, id: data.id, ownerId: data.owner_id, isPublic: data.is_public, members: await loadCloudServerMembers(data.id) };
      await loadCloudServerMessages(linkedServer);
      await loadCloudServerActivity(linkedServer);
      state.servers.push(linkedServer);
    } catch (error) { inviteError = `That server link could not be joined: ${error.message}`; }
  }
  state.authenticated = true;
  currentServerId = state.servers[0]?.id || null;
  currentChannelId = getChannels().find(channel => channel.categoryType === 'text')?.id || '';
  const linkedChannel = linkedServer?.categories.flatMap(category => category.channels).find(channel => channel.id === params.get('channel'));
  if (linkedServer) { currentServerId = linkedServer.id; currentChannelId = linkedChannel?.id || linkedServer.categories[0]?.channels[0]?.id || ''; }
  currentPage = 'home'; activeDMUsername = null;
  if (!saved) saveState();
  $('#authDialog').close(); renderAuth();
  subscribeToServerMessages(currentServerId);
  subscribeToPartyUpdates();
  if (inviteError) showToast(inviteError);
}

async function loadCloudFriends(userId) {
  const { data: links, error: linkError } = await cloudClient.from('friendships').select('user_a, user_b').or(`user_a.eq.${userId},user_b.eq.${userId}`);
  if (linkError) throw linkError;
  const friendIds = (links || []).map(link => link.user_a === userId ? link.user_b : link.user_a);
  if (!friendIds.length) return [];
  const { data: profiles, error: profileError } = await cloudClient.from('profiles').select('id, username, display_name, bio').in('id', friendIds);
  if (profileError) throw profileError;
  return (profiles || []).map(person => ({ id: person.id, username: person.username, name: person.display_name, initials: initialsFor(person.display_name), tone: 'tone-d', bio: person.bio || '' }));
}

async function loadCloudParties() {
  const { data: parties, error } = await cloudClient.from('gaming_parties')
    .select('id, host_id, game, title, description, slots, created_at')
    .order('created_at', { ascending: false }).limit(100);
  if (error) throw error;
  if (!parties?.length) return [];
  const ids = parties.map(party => party.id);
  const hostIds = [...new Set(parties.map(party => party.host_id))];
  const [rosterResult, profilesResult] = await Promise.all([
    cloudClient.from('gaming_party_members').select('party_id, user_id').in('party_id', ids),
    cloudClient.from('profiles').select('id, display_name').in('id', hostIds)
  ]);
  if (rosterResult.error) throw rosterResult.error;
  if (profilesResult.error) throw profilesResult.error;
  const profiles = new Map((profilesResult.data || []).map(profile => [profile.id, profile.display_name]));
  const members = new Map();
  for (const row of rosterResult.data || []) members.set(row.party_id, [...(members.get(row.party_id) || []), row.user_id]);
  return parties.map(party => {
    const host = profiles.get(party.host_id) || 'Player';
    return { id: party.id, hostId: party.host_id, host, hostInitials: initialsFor(host), tone: party.host_id === cloudUserId ? 'tone-you' : 'tone-d', game: party.game, title: party.title, description: party.description, slots: party.slots, memberIds: members.get(party.id) || [], createdAt: party.created_at };
  });
}

function subscribeToPartyUpdates() {
  if (!cloudClient || livePartyChannel) return;
  const refresh = () => loadCloudParties().then(parties => {
    state.parties = parties;
    if (state.authenticated && currentPage === 'party') renderParties();
  }).catch(error => showToast(`Party board update failed: ${error.message}`));
  livePartyChannel = cloudClient.channel('sidequest-party-board')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'gaming_parties' }, refresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'gaming_party_members' }, refresh)
    .subscribe();
}

async function joinGamingParty(id) {
  const party = state.parties.find(item => item.id === id);
  if (!party) return;
  if (party.hostId === cloudUserId) { showToast('You are hosting this party'); return; }
  if (party.memberIds.includes(cloudUserId)) { showToast('You already joined this party'); return; }
  const { error } = await cloudClient.rpc('join_gaming_party', { target_party_id: id });
  if (error) { showToast(error.message || 'Could not join that party'); return; }
  state.parties = await loadCloudParties();
  renderParties();
  showToast('You joined the party roster. Live voice rooms need a voice service.');
}

async function leaveGamingParty(id) {
  const { error } = await cloudClient.rpc('leave_gaming_party', { target_party_id: id });
  if (error) { showToast(error.message || 'Could not leave that party'); return; }
  state.parties = await loadCloudParties();
  renderParties();
  showToast('You left the party roster');
}

async function toggleEventRsvp(id) {
  const server = getServer();
  const eventItem = server?.categories.flatMap(category => category.channels || []).find(channel => channel.id === currentChannelId)?.events?.find(item => item.id === id);
  if (!eventItem || !server) return;
  const result = eventItem.joined
    ? await cloudClient.from('server_event_rsvps').delete().eq('event_id', id).eq('user_id', cloudUserId)
    : await cloudClient.from('server_event_rsvps').insert({ server_id: server.id, event_id: id, user_id: cloudUserId });
  if (result.error) { showToast(result.error.message || 'Could not update your RSVP'); return; }
  await loadCloudServerActivity(server);
  renderStage();
}

async function loadCloudServerMembers(serverId) {
  const { data: rows, error } = await cloudClient.from('server_members').select('user_id, role').eq('server_id', serverId);
  if (error) throw error;
  const ids = (rows || []).map(row => row.user_id);
  if (!ids.length) return [];
  const { data: profiles, error: profileError } = await cloudClient.from('profiles').select('id, username, display_name').in('id', ids);
  if (profileError) throw profileError;
  const byId = new Map((profiles || []).map(person => [person.id, person]));
  return rows.map(row => {
    const person = byId.get(row.user_id) || { id: row.user_id, username: 'player', display_name: 'Player' };
    return { id: person.id, username: person.username, name: person.display_name, initials: initialsFor(person.display_name), tone: person.id === cloudUserId ? 'tone-you' : 'tone-d', role: row.role };
  });
}

function localMessageFromRow(row) {
  return { id: row.id, user: row.display_name, username: row.username, initials: initialsFor(row.display_name), tone: row.user_id === cloudUserId ? 'tone-you' : 'tone-d', time: new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(new Date(row.created_at)), text: row.content, embed: row.payload?.embed || undefined };
}

function localDMFromRow(row, friend) {
  const mine = row.sender_id === cloudUserId;
  const person = mine ? state.profile : friend;
  return { id: row.id, user: person.name, username: person.username, initials: initialsFor(person.name), tone: mine ? 'tone-you' : 'tone-d', time: new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(new Date(row.created_at)), text: row.content, embed: row.payload?.embed || undefined };
}

async function persistDirectMessage(friend, message) {
  const { data, error } = await cloudClient.from('direct_messages').insert({ sender_id: cloudUserId, recipient_id: friend.id, content: message.text, payload: message.embed ? { embed: message.embed } : {} }).select('id, sender_id, recipient_id, content, payload, created_at').single();
  if (error) throw error;
  return localDMFromRow(data, friend);
}

async function loadDirectMessages(friend) {
  const { data, error } = await cloudClient.from('direct_messages')
    .select('id, sender_id, recipient_id, content, payload, created_at')
    .or(`and(sender_id.eq.${cloudUserId},recipient_id.eq.${friend.id}),and(sender_id.eq.${friend.id},recipient_id.eq.${cloudUserId})`)
    .order('created_at', { ascending: false }).limit(300);
  if (error) throw error;
  state.dmMessages[friend.username] = (data || []).reverse().map(row => localDMFromRow(row, friend));
  if (currentPage === 'dm' && activeDMUsername === friend.username) renderStage();
}

function subscribeToDirectMessages(friend) {
  if (!cloudClient || activeDMProfileId === friend.id) return;
  if (liveDMChannel) cloudClient.removeChannel(liveDMChannel);
  activeDMProfileId = friend.id;
  const receive = ({ new: row }) => {
    if (![row.sender_id, row.recipient_id].includes(cloudUserId)) return;
    const friendId = row.sender_id === cloudUserId ? row.recipient_id : row.sender_id;
    const target = state.friends.find(item => item.id === friendId);
    if (!target) return;
    const messages = state.dmMessages[target.username] ||= [];
    if (messages.some(message => message.id === row.id)) return;
    messages.push(localDMFromRow(row, target));
    if (currentPage === 'dm' && activeDMUsername === target.username) renderStage();
  };
  liveDMChannel = cloudClient.channel(`sidequest-dm-${cloudUserId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'direct_messages', filter: `sender_id=eq.${cloudUserId}` }, receive)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'direct_messages', filter: `recipient_id=eq.${cloudUserId}` }, receive)
    .subscribe();
}

async function loadCloudServerMessages(server) {
  const { data: rows, error } = await cloudClient.from('server_messages').select('id, server_id, channel_id, user_id, username, display_name, content, payload, created_at').eq('server_id', server.id).order('created_at', { ascending: false }).limit(300);
  if (error) throw error;
  const channels = new Map((server.categories || []).flatMap(category => category.channels || []).map(channel => [channel.id, channel]));
  for (const channel of channels.values()) channel.messages = [];
  for (const row of (rows || []).reverse()) {
    const channel = channels.get(row.channel_id);
    if (channel) channel.messages.push(localMessageFromRow(row));
  }
}

async function loadCloudServerActivity(server) {
  const [postsResult, eventsResult] = await Promise.all([
    cloudClient.from('server_forum_posts').select('id, server_id, channel_id, author_id, title, body, created_at').eq('server_id', server.id).order('created_at', { ascending: false }).limit(200),
    cloudClient.from('server_events').select('id, server_id, channel_id, author_id, title, game, starts_at').eq('server_id', server.id).order('starts_at', { ascending: true }).limit(200)
  ]);
  if (postsResult.error) throw postsResult.error;
  if (eventsResult.error) throw eventsResult.error;
  const posts = postsResult.data || [];
  const events = eventsResult.data || [];
  const postIds = posts.map(post => post.id);
  const eventIds = events.map(item => item.id);
  const [repliesResult, rsvpsResult] = await Promise.all([
    postIds.length ? cloudClient.from('server_forum_replies').select('id, server_id, post_id, author_id, body, created_at').in('post_id', postIds).order('created_at', { ascending: true }) : Promise.resolve({ data: [], error: null }),
    eventIds.length ? cloudClient.from('server_event_rsvps').select('event_id, user_id').in('event_id', eventIds) : Promise.resolve({ data: [], error: null })
  ]);
  if (repliesResult.error) throw repliesResult.error;
  if (rsvpsResult.error) throw rsvpsResult.error;
  const authorIds = [...new Set([...posts.map(post => post.author_id), ...(repliesResult.data || []).map(reply => reply.author_id)])];
  const profilesResult = authorIds.length ? await cloudClient.from('profiles').select('id, display_name').in('id', authorIds) : { data: [], error: null };
  if (profilesResult.error) throw profilesResult.error;
  const names = new Map((profilesResult.data || []).map(profile => [profile.id, profile.display_name]));
  const repliesByPost = new Map();
  for (const reply of repliesResult.data || []) repliesByPost.set(reply.post_id, [...(repliesByPost.get(reply.post_id) || []), { author: names.get(reply.author_id) || 'Player', text: reply.body }]);
  const rsvpsByEvent = new Map();
  for (const rsvp of rsvpsResult.data || []) rsvpsByEvent.set(rsvp.event_id, [...(rsvpsByEvent.get(rsvp.event_id) || []), rsvp.user_id]);
  const channels = (server.categories || []).flatMap(category => category.channels || []);
  for (const channel of channels) {
    if (channel.kind === 'forum') channel.posts = posts.filter(post => post.channel_id === channel.id).map(post => {
      const replyItems = repliesByPost.get(post.id) || [];
      return { id: post.id, author: names.get(post.author_id) || 'Player', title: post.title, body: post.body, replies: replyItems.length, views: 1, time: new Intl.DateTimeFormat([], { month: 'short', day: 'numeric' }).format(new Date(post.created_at)), replyItems };
    });
    if (channel.kind === 'events') channel.events = events.filter(item => item.channel_id === channel.id).map(item => {
      const start = new Date(item.starts_at);
      const goingIds = rsvpsByEvent.get(item.id) || [];
      return { id: item.id, title: item.title, game: item.game, when: new Intl.DateTimeFormat([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(start), month: new Intl.DateTimeFormat([], { month: 'short' }).format(start).toUpperCase(), day: String(start.getDate()), going: goingIds.length, joined: goingIds.includes(cloudUserId) };
    });
  }
}

async function loadCloudServers(userId) {
  const { data: memberships, error: membershipError } = await cloudClient.from('server_members').select('server_id').eq('user_id', userId);
  if (membershipError) throw membershipError;
  const ids = (memberships || []).map(item => item.server_id);
  if (!ids.length) return [];
  const { data: rows, error } = await cloudClient.from('server_data').select('id, owner_id, is_public, data').in('id', ids);
  if (error) throw error;
  const servers = [];
  for (const row of rows || []) {
    const server = { ...row.data, id: row.id, ownerId: row.owner_id, isPublic: row.is_public, members: await loadCloudServerMembers(row.id) };
    await loadCloudServerMessages(server);
    await loadCloudServerActivity(server);
    servers.push(server);
  }
  return servers;
}

async function loadCommunityServers() {
  const { data, error } = await cloudClient.from('community_listings').select('server_id, name, short, game, description, member_count').order('updated_at', { ascending: false }).limit(100);
  if (error) throw error;
  return (data || []).map(item => ({ id: item.server_id, name: item.name, short: item.short, game: item.game, description: item.description, members: item.member_count }));
}

function subscribeToServerMessages(serverId) {
  if (!cloudClient || liveMessageServerId === serverId) return;
  if (liveMessageChannel) cloudClient.removeChannel(liveMessageChannel);
  liveMessageServerId = serverId;
  if (!serverId) { liveMessageChannel = null; return; }
  const refreshActivity = () => {
    const server = state.servers.find(item => item.id === serverId);
    if (!server) return;
    loadCloudServerActivity(server).then(() => {
      if (currentServerId === serverId && currentPage === 'home') renderStage();
    }).catch(error => showToast(`Server activity update failed: ${error.message}`));
  };
  liveMessageChannel = cloudClient.channel(`sidequest-server-${serverId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'server_messages', filter: `server_id=eq.${serverId}` }, ({ new: row }) => {
      const server = state.servers.find(item => item.id === row.server_id);
      const channel = server?.categories.flatMap(category => category.channels).find(item => item.id === row.channel_id);
      if (!channel || channel.messages.some(message => message.id === row.id) || (channel.mediaItems || []).some(message => message.id === row.id)) return;
      channel.messages.push(localMessageFromRow(row));
      if (currentServerId === server.id && currentChannelId === channel.id && currentPage === 'home') renderStage();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'server_forum_posts', filter: `server_id=eq.${serverId}` }, refreshActivity)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'server_forum_replies', filter: `server_id=eq.${serverId}` }, refreshActivity)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'server_events', filter: `server_id=eq.${serverId}` }, refreshActivity)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'server_event_rsvps', filter: `server_id=eq.${serverId}` }, refreshActivity)
    .subscribe();
}

function openSignupDialog() {
  openAuthModal('Create your account', `<p class="modal-copy">Use your email to verify your account. No password needed.</p><form class="modal-form" id="signupForm"><label>Email address<input name="email" type="email" autocomplete="email" placeholder="name@yourmail.com" required></label><label>Display name<input name="displayName" maxlength="32" placeholder="How friends know you" required></label><label>Username<input name="username" minlength="3" maxlength="20" pattern="[A-Za-z0-9_.]+" placeholder="playername" required></label><label>About you <span class="optional">OPTIONAL</span><textarea name="bio" maxlength="120" placeholder="Games you play, what you’re into…"></textarea></label><div class="auth-inline-error" id="signupError"></div><button class="modal-submit" type="submit">Send verification code</button></form><button class="resend-link" data-action="close-auth">Already have an account? Sign in</button>`);
}

function renderApp() {
  if (!state.profile) return;
  if (!state.servers.some(server => server.id === currentServerId)) currentServerId = state.servers[0]?.id || null;
  const profile = state.profile;
  $('#railAvatar').textContent = initialsFor(profile.name);
  $('#userMenu').title = `${profile.name} (@${profile.username})`;
  if (getServer()) ensureProfileInServer(getServer());
  renderServerRail();
  renderSidebar();
  decorateChannels();
  renderMembers();
  renderStage();
}

function ensureProfileInServer(server) {
  if (!server) return;
  server.members ||= [];
  const existing = server.members.find(member => member.username === state.profile.username);
  if (existing) { existing.name = state.profile.name; existing.initials = initialsFor(state.profile.name); existing.tone = 'tone-you'; existing.role ||= server.id === state.servers[0].id ? 'Owner' : 'Member'; }
  else server.members.unshift({ username: state.profile.username, name: state.profile.name, initials: initialsFor(state.profile.name), tone: 'tone-you', role: server.members.some(member => member.role === 'Owner') ? 'Member' : 'Owner' });
  saveState();
}

function renderServerRail() {
  const stack = $('#serverStack');
  stack.innerHTML = state.servers.map(server => `<button class="server-icon ${server.id === currentServerId && currentPage === 'home' ? 'active' : ''}" data-server="${escapeHtml(server.id)}" title="${escapeHtml(server.name)}" aria-label="${escapeHtml(server.name)}">${escapeHtml(server.short || initialsFor(server.name))}${server.id === currentServerId ? '<i class="unread-dot"></i>' : ''}</button>`).join('');
  $$('.rail-home, .rail-tool, .server-discover').forEach(button => button.classList.toggle('active', (button.dataset.page || '') === currentPage));
}

function renderSidebar() {
  const server = getServer();
  if (currentPage === 'friends') {
    $('#serverQuickActions').hidden = true;
    $('#serverHeadingIcon').textContent = 'FR'; $('#serverHeadingName').textContent = 'Friends'; $('#serverHeadingGame').textContent = 'Your people';
    $('#serverMenuButton').dataset.action = 'friends';
    $('#serverMoreButton').disabled = true;
    $('#channelList').innerHTML = `<div class="channel-category"><div class="category-head"><span>DIRECT MESSAGES</span><button data-action="add-friend" title="Add a friend">+</button></div>${state.friends.map(item => `<button class="channel-row" data-dm="${escapeHtml(item.username)}"><span class="member-avatar ${escapeHtml(item.tone)}">${escapeHtml(item.initials)}</span><span class="channel-title">${escapeHtml(item.name)}</span></button>`).join('')}</div><button class="quick-action dm-add-friend" data-action="add-friend">+ Add a friend</button>`;
    $('#onlineCount').textContent = `${state.friends.length} friends`;
    return;
  }
  if (currentPage === 'dm' && activeDMUsername) {
    $('#serverQuickActions').hidden = true;
    const friend = getFriend(activeDMUsername);
    $('#serverHeadingIcon').textContent = 'DM'; $('#serverHeadingName').textContent = 'Direct Messages'; $('#serverHeadingGame').textContent = 'Friends';
    $('#serverMenuButton').dataset.action = 'friends';
    $('#serverMoreButton').disabled = true;
    $('#channelList').innerHTML = `<div class="channel-category"><div class="category-head"><span>DIRECT MESSAGES</span><button data-action="add-friend" title="Add a friend">+</button></div>${state.friends.map(item => `<button class="channel-row ${item.username === activeDMUsername ? 'active' : ''}" data-dm="${escapeHtml(item.username)}"><span class="member-avatar ${item.tone}">${escapeHtml(item.initials)}</span><span class="channel-title">${escapeHtml(item.name)}</span></button>`).join('')}</div><button class="quick-action dm-add-friend" data-action="add-friend">+ Add a friend</button>`;
    $('#onlineCount').textContent = `${state.friends.length} friends`;
    return;
  }
  if (!server) {
    $('#serverHeadingIcon').textContent = '+'; $('#serverHeadingName').textContent = 'No server selected'; $('#serverHeadingGame').textContent = 'Create or join a server';
    $('#serverMenuButton').dataset.action = 'create-server'; $('#serverQuickActions').hidden = true;
    $('#serverMoreButton').disabled = true;
    $('#onlineCount').textContent = 'No server';
    $('#channelList').innerHTML = '<div class="sidebar-empty">Your servers will show up here.</div><button class="quick-action dm-add-friend" data-action="create-server">+ Create a server</button><button class="quick-action dm-add-friend" data-page="discover">⌕ Discover servers</button>';
    return;
  }
  $('#serverQuickActions').hidden = false;
  $('#serverHeadingIcon').textContent = server.short || initialsFor(server.name);
  $('#serverHeadingName').textContent = server.name;
  $('#serverHeadingGame').textContent = server.game || 'Gaming server';
  $('#serverMenuButton').dataset.action = 'server-menu';
  $('#serverQuickActions').querySelector('[data-action="invite"]').hidden = !canManageChannels(server);
  $('#serverQuickActions').querySelector('[data-action="share-server"]').hidden = server.ownerId !== cloudUserId && currentRole(server) !== 'Owner';
  $('#serverMoreButton').disabled = !server.members.some(member => member.username === state.profile.username && ['Owner', 'Admin'].includes(member.role));
  $('#onlineCount').textContent = `${server.members.length} members`;
  $('#channelList').innerHTML = (server.categories || []).map(category => `<section class="channel-category"><div class="category-head"><span>${escapeHtml(category.name)}</span><button data-create-type="${escapeHtml(category.type)}" title="Create ${category.type === 'voice' ? 'voice room' : 'text channel'}">+</button></div>${category.channels.map(channel => `<button class="channel-row ${channel.id === currentChannelId && currentPage === 'home' ? 'active' : ''} ${category.type === 'voice' ? 'voice-channel' : ''}" data-channel="${escapeHtml(channel.id)}" data-channel-type="${escapeHtml(category.type)}">${category.type === 'voice' ? '<svg viewBox="0 0 24 24"><path d="M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M6 10v1a6 6 0 0 0 12 0v-1M12 17v4M9 21h6"/></svg>' : '<span class="channel-hash">#</span>'}<span class="channel-title">${escapeHtml(channel.name)}</span>${category.type === 'voice' && channel.participants?.length ? `<span class="voice-member-count">${channel.participants.length}</span>` : ''}</button>${category.type === 'voice' && channel.participants?.length ? `<div class="voice-inline-members">${channel.participants.map(username => { const person = getFriend(username) || server.members.find(member => member.username === username) || { username, name: username, initials: initialsFor(username), tone: 'tone-d' }; return `<div class="voice-inline-member"><span class="tiny-avatar ${person.tone}">${escapeHtml(person.initials)}</span>${escapeHtml(person.name)}<i class="voice-speaking"></i></div>`; }).join('')}</div>` : ''}`).join('')}</section>`).join('');
}

function renderMembers() {
  const server = getServer();
  if (!server) { $('#memberTotal').textContent = '0'; $('#membersList').innerHTML = '<div class="empty-message">Join a server to see its members.</div>'; return; }
  $('#memberTotal').textContent = String(server.members.length);
  const memberRow = member => `<div class="member-row" data-member-profile="${escapeHtml(member.username)}"><span class="member-avatar ${escapeHtml(member.tone || 'tone-d')}">${escapeHtml(member.initials || initialsFor(member.name))}</span><span class="member-copy"><strong>${escapeHtml(member.name)}${member.username === state.profile.username ? ' (you)' : ''}</strong><small>${escapeHtml(member.role || 'Member')}</small></span>${member.role === 'Owner' ? '<span class="member-role-mark">◆</span>' : ''}</div>`;
  $('#membersList').innerHTML = `<div class="member-group-title">MEMBERS — ${server.members.length}</div>${server.members.map(memberRow).join('')}`;
}

function decorateChannels() {
  const symbols = { text: '#', announcement: '▤', forum: '▧', media: '▣', events: '◷' };
  for (const row of $$('[data-channel]', $('#channelList'))) {
    const channel = getChannels().find(item => item.id === row.dataset.channel);
    if (!channel) continue;
    row.dataset.kind = channel.kind;
    const icon = $('.channel-hash', row);
    if (icon) { icon.textContent = symbols[channel.kind] || '#'; icon.classList.add(`kind-${channel.kind}`); }
    if (channel.kind === 'stage') {
      const svg = $('svg', row);
      if (svg) svg.innerHTML = '<path d="M4 9v6M8 6v12M12 3v18M16 6v12M20 9v6"/>';
    }
  }
  if (currentPage === 'home' && getServer()) $$('.category-head button[data-create-type]', $('#channelList')).forEach(button => button.hidden = !canManageChannels());
}

function renderStage() {
  const chat = $('#chatView'), voice = $('#voiceView'), utility = $('#utilityView');
  const noServerHome = !getServer() && currentPage === 'home';
  const isUtility = ['friends', 'discover', 'party', 'settings'].includes(currentPage) || noServerHome;
  const isVoice = currentPage === 'home' && ['voice', 'stage'].includes(getChannel()?.kind);
  utility.hidden = !isUtility; chat.hidden = isUtility || isVoice; voice.hidden = isUtility || !isVoice;
  $('#membersPanel').hidden = isUtility || currentPage === 'dm' || noServerHome;
  $('#membersPanel').classList.remove('open');
  if (isUtility) {
    if (noServerHome) renderNoServer(); else renderUtility();
    $('#topbarHash').textContent = noServerHome ? '+' : currentPage === 'friends' ? '✦' : currentPage === 'party' ? '⌘' : currentPage === 'discover' ? '⌕' : '⚙';
    $('#topbarTitle').textContent = noServerHome ? 'Welcome to Sidequest' : ({ friends: 'Friends', discover: 'Discover servers', party: 'Squad finder', settings: 'Settings' })[currentPage];
    $('#topbarTopic').textContent = noServerHome ? 'Create or join a server to get started.' : ({ friends: 'Your people and direct chats.', discover: 'Find a server for your next game.', party: 'Find players for your next match.' })[currentPage] || '';
    return;
  }
  if (currentPage === 'dm' && activeDMUsername) {
    const friend = getFriend(activeDMUsername);
    $('#topbarHash').textContent = '✉'; $('#topbarTitle').textContent = friend?.name || activeDMUsername; $('#topbarTopic').textContent = 'Direct message';
    renderDM();
    return;
  }
  const channel = getChannel();
  if (!channel) return;
  $('#topbarHash').textContent = channel.kind === 'stage' ? '≋' : channel.kind === 'voice' ? '◖' : channel.kind === 'announcement' ? '▤' : channel.kind === 'forum' ? '▧' : channel.kind === 'media' ? '▣' : channel.kind === 'events' ? '◷' : '#';
  $('#topbarTitle').textContent = channel.name;
  $('#topbarTopic').textContent = channel.topic || (channel.categoryType === 'voice' ? 'Voice room' : `A text channel in ${getServer().name}.`);
  if (isVoice) renderVoice();
  else renderChat();
}

function renderNoServer() {
  $('#utilityView').innerHTML = `<div class="no-server-view"><span class="no-server-mark">+</span><div class="utility-eyebrow">YOUR LOBBY STARTS HERE</div><h1>Bring your squad together.</h1><p>You haven’t joined a server yet. Create one for your friends or discover a gaming community to join.</p><div class="no-server-actions"><button class="small-primary" data-action="create-server">+ Create a server</button><button class="outline-button" data-page="discover">Discover servers</button></div><div class="no-server-note">You’ll only see servers you create or join.</div></div>`;
}

function renderChat() {
  const channel = getChannel();
  if (!channel) return;
  if (channel.kind === 'forum') { renderForum(channel); return; }
  if (channel.kind === 'media') { renderMedia(channel); return; }
  if (channel.kind === 'events') { renderEvents(channel); return; }
  const icon = channel.kind === 'announcement' ? '▤' : '#';
  const introTitle = channel.kind === 'announcement' ? 'Server announcements' : `Welcome to #${channel.name}`;
  $('#channelIntro').innerHTML = `<div class="intro-hash">${icon}</div><h1>${escapeHtml(introTitle)}</h1><p>${escapeHtml(channel.topic || `A text channel in ${getServer().name}.`)}</p><div class="intro-subtitle">${channel.kind === 'announcement' ? 'Important news and updates from this server.' : `This is the beginning of the #${escapeHtml(channel.name)} channel.`}</div>`;
  const messages = channel.messages || [];
  $('#messages').innerHTML = messages.length ? messages.map(renderMessage).join('') : '<div class="empty-message">No messages yet. Say hello to your server.</div>';
  $('#messageInput').placeholder = `Message #${channel.name}`;
  $('#messageForm').hidden = false;
  requestAnimationFrame(() => { $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight; });
}

function renderForum(channel) {
  channel.posts ||= [];
  $('#channelIntro').innerHTML = `<div class="intro-hash">▧</div><div class="feature-intro-row"><div><h1>${escapeHtml(channel.name)}</h1><p>${escapeHtml(channel.topic || 'Start a discussion, ask a question, or look for players.')}</p></div><button class="small-primary" data-action="create-forum-post">+ New post</button></div>`;
  $('#messages').innerHTML = channel.posts.length ? channel.posts.map(post => `<article class="forum-post"><div class="forum-post-main"><div class="message-meta"><strong>${escapeHtml(post.author)}</strong><time>${escapeHtml(post.time)}</time></div><h3>${escapeHtml(post.title)}</h3><p>${escapeHtml(post.body)}</p><div class="forum-post-meta"><span>▤ ${post.replies || 0} replies</span></div></div><button class="post-open" data-open-post="${escapeHtml(post.id)}">Open thread →</button></article>`).join('') : '<div class="empty-message feature-empty">No discussions yet. Start the first thread.</div>';
  $('#messageForm').hidden = true;
}

function renderMedia(channel) {
  channel.mediaItems ||= [];
  $('#channelIntro').innerHTML = `<div class="intro-hash">▣</div><div class="feature-intro-row"><div><h1>${escapeHtml(channel.name)}</h1><p>${escapeHtml(channel.topic || 'Share GIFs, game clips, screenshots, and reactions.')}</p></div><button class="small-primary" data-action="gif">GIF picker</button></div>`;
  const items = [...channel.mediaItems, ...(channel.messages || [])];
  $('#messages').innerHTML = items.length ? `<div class="media-gallery">${items.map(item => `<article class="media-tile"><div class="media-tile-preview ${item.embed?.type === 'gif' ? 'animated-gif' : ''}"><span>${escapeHtml(item.embed?.icon || '✦')}</span><small>${escapeHtml(item.embed?.type === 'gif' ? 'GIF' : 'MEDIA')}</small></div><div class="media-tile-caption"><strong>${escapeHtml(item.user || state.profile.name)}</strong><span>${escapeHtml(item.embed?.title || item.text)}</span></div></article>`).join('')}</div>` : '<div class="empty-message feature-empty">This gallery is waiting for its first clip or GIF.</div>';
  $('#messageForm').hidden = false;
  $('#messageInput').placeholder = 'Share a caption or choose a GIF…';
}

function renderEvents(channel) {
  channel.events ||= [];
  $('#channelIntro').innerHTML = `<div class="intro-hash">◷</div><div class="feature-intro-row"><div><h1>${escapeHtml(channel.name)}</h1><p>${escapeHtml(channel.topic || 'Plan game nights, tournaments, and watch parties.')}</p></div><button class="small-primary" data-action="create-event">+ Schedule event</button></div>`;
  $('#messages').innerHTML = channel.events.length ? `<div class="event-list">${channel.events.map(item => `<article class="server-event"><div class="event-date-block"><span>${escapeHtml(item.month)}</span><strong>${escapeHtml(item.day)}</strong></div><div class="server-event-info"><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.when)} · ${escapeHtml(item.game || 'Community event')}</span><small>${item.going} going</small></div><button class="small-primary" data-event-rsvp="${escapeHtml(item.id)}">${item.joined ? 'Going ✓' : 'Interested'}</button></article>`).join('')}</div>` : '<div class="empty-message feature-empty">No events scheduled. Set up the next game night.</div>';
  $('#messageForm').hidden = true;
}

function renderMessage(message) {
  const isYou = message.username === state.profile.username;
  const reactions = message.reactions?.length ? `<div class="message-reactions">${message.reactions.map(item => `<button class="reaction" data-reaction="${escapeHtml(item.emoji)}"><span>${escapeHtml(item.emoji)}</span> ${item.count}</button><button class="reaction" data-add-reaction="${escapeHtml(item.emoji)}" title="React">+</button></div>`).join('')}</div>` : '';
  const embed = message.embed ? `<div class="message-image-card ${message.embed.type === 'gif' ? 'gif-message-card' : ''}"><span class="game-thumb">${escapeHtml(message.embed.icon || '✦')}</span><span><strong>${escapeHtml(message.embed.title)}</strong><small>${escapeHtml(message.embed.subtitle)}</small></span></div>` : '';
  return `<article class="message"><div class="message-avatar ${escapeHtml(message.tone || (isYou ? 'tone-you' : 'tone-d'))}">${escapeHtml(message.initials || initialsFor(message.user))}</div><div class="message-content"><div class="message-meta"><strong>${escapeHtml(isYou ? state.profile.name : message.user)}</strong>${message.role ? `<span class="message-role">${escapeHtml(message.role.toUpperCase())}</span>` : ''}<time>${escapeHtml(message.time || '')}</time><span class="message-tools"><button data-action="message-reply" title="Reply">↩</button><button data-action="message-react" title="React">☺</button><button data-action="message-more" title="More">···</button></span></div><div class="message-text">${escapeHtml(message.text)}</div>${embed}${reactions}</div></article>`;
}

function renderDM() {
  const friend = getFriend(activeDMUsername) || { name: activeDMUsername, username: activeDMUsername, initials: initialsFor(activeDMUsername), tone: 'tone-d' };
  $('#channelIntro').innerHTML = `<div class="intro-hash">✉</div><h1>${escapeHtml(friend.name)}</h1><p>This is the beginning of your direct message with <strong>@${escapeHtml(friend.username)}</strong>.</p><div class="intro-subtitle">Only you and ${escapeHtml(friend.name)} can see this conversation.</div>`;
  const items = state.dmMessages[friend.username] || [];
  $('#messages').innerHTML = items.length ? items.map(renderMessage).join('') : '<div class="empty-message">This is the start of your direct message. Say hello.</div>';
  $('#messageInput').placeholder = `Message @${friend.username}`;
  $('#messageForm').hidden = false;
  requestAnimationFrame(() => { $('#chatScroll').scrollTop = $('#chatScroll').scrollHeight; });
}

function renderVoice() {
  const channel = getChannel();
  const roomType = channel?.kind === 'stage' ? 'stage room' : 'voice room';
  $('#voiceView').innerHTML = `<div class="voice-room-card"><div class="voice-room-icon"><svg viewBox="0 0 24 24"><path d="M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M6 10v1a6 6 0 0 0 12 0v-1M12 17v4M9 21h6"/></svg></div><h2>${escapeHtml(channel?.name || 'Voice room')}</h2><p>This ${roomType} is ready for your server. Live audio is not connected to the public build.</p><div class="empty-message">Text chat, friends, servers, and community discovery are connected. Add a voice provider to enable live calls and room audio.</div><div class="voice-controls"><button class="voice-control" data-action="voice-setup" disabled>Live audio setup required</button></div></div>`;
  $('#messageForm').hidden = true;
}

function renderUtility() {
  if (currentPage === 'friends') renderFriends();
  else if (currentPage === 'discover') renderDiscover();
  else if (currentPage === 'party') renderParties();
  else renderSettings();
}

function renderFriends() {
  const friends = state.friends;
  $('#utilityView').innerHTML = `<div class="utility-wrap"><div class="utility-eyebrow">YOUR PEOPLE</div><div class="utility-heading"><div><h1>Friends</h1><p>Add friends, message them, and bring them into your gaming servers.</p></div><button class="small-primary" data-action="add-friend">+ Add friend</button></div><form class="friends-toolbar" id="friendAddForm"><input class="dark-input" name="username" placeholder="Add by username — e.g. @playername" autocomplete="off" required><button class="small-primary" type="submit">Add friend</button></form><div class="friend-section-label">ALL FRIENDS · ${state.friends.length}</div><div class="friend-list">${friends.length ? friends.map(friend => `<div class="friend-card"><span class="member-avatar ${escapeHtml(friend.tone || 'tone-d')}">${escapeHtml(friend.initials || initialsFor(friend.name))}</span><div class="friend-details"><strong>${escapeHtml(friend.name)} <span class="member-role-mark">@${escapeHtml(friend.username)}</span></strong><small>Sidequest friend</small></div><div class="friend-actions"><button data-dm="${escapeHtml(friend.username)}">Message</button><button data-call-friend="${escapeHtml(friend.username)}">Call</button><button data-remove-friend="${escapeHtml(friend.username)}" title="Remove friend">···</button></div></div>`).join('') : '<div class="empty-message">No friends yet. Add someone by username to start a direct message.</div>'}</div></div>`;
}

function renderDiscover() {
  const cards = state.communityServers || [];
  $('#utilityView').innerHTML = `<div class="utility-wrap"><div class="utility-eyebrow">SERVER DISCOVERY</div><div class="utility-heading"><div><h1>Find your next server.</h1><p>Join a gaming community, or publish yours so other players can discover it.</p></div><button class="small-primary" data-action="create-server">+ Create a server</button></div><div class="friends-toolbar"><input class="dark-input" id="serverSearch" placeholder="Search games or communities"><button class="small-primary" data-action="server-search">Search</button></div><div class="server-grid" id="serverGrid">${cards.length ? cards.map(server => `<article class="server-card" data-search-card="${escapeHtml(`${server.name} ${server.game} ${server.description}`.toLowerCase())}"><div class="server-card-cover"><span class="server-card-icon">${escapeHtml(server.short || initialsFor(server.name))}</span></div><div class="server-card-body"><h3>${escapeHtml(server.name)}</h3><p>${escapeHtml(server.description || 'A gaming community for your people.')}</p><div class="server-card-meta">${Number(server.members || 0).toLocaleString()} members <span class="game-tag">${escapeHtml(server.game || 'GAMING')}</span></div><div class="server-card-actions"><button class="small-primary" data-join-server="${escapeHtml(server.id)}">${state.servers.some(item => item.id === server.id) ? 'Open server' : 'Join server'}</button><button data-server-info="${escapeHtml(server.id)}">Details</button></div></div></article>`).join('') : '<div class="empty-message feature-empty">No public servers yet. Create one and publish it to the community.</div>'}</div></div>`;
}

function renderParties() {
  $('#utilityView').innerHTML = `<div class="utility-wrap"><div class="utility-eyebrow">PLAY TOGETHER</div><div class="utility-heading"><div><h1>Squad finder</h1><p>Find people for your next game and join an open party roster.</p></div><button class="small-primary" data-action="create-party">+ Start a party</button></div><div class="party-controls"><input class="dark-input" id="partySearch" placeholder="Filter by game"><button class="small-primary" data-action="party-search">Find a squad</button></div><div class="party-grid" id="partyGrid">${state.parties.map(party => { const joined = party.memberIds.includes(cloudUserId); const hosted = party.hostId === cloudUserId; const label = hosted ? 'Your party' : joined ? 'Leave party' : party.slots > 0 ? 'Join party' : 'Party full'; return `<article class="party-card" data-party-game="${escapeHtml(party.game.toLowerCase())}"><div class="party-card-head"><span class="game-tag">${escapeHtml(party.game)}</span><span class="slots-tag">${party.slots} ${party.slots === 1 ? 'spot' : 'spots'} open</span></div><h3>${escapeHtml(party.title)}</h3><p>${escapeHtml(party.description || 'Join this party and meet the squad.')}</p><div class="party-card-foot"><span class="party-owner"><i class="member-avatar ${escapeHtml(party.tone)}">${escapeHtml(party.hostInitials)}</i> ${escapeHtml(party.host)}</span><button class="small-primary" data-party-action="${joined ? 'leave' : 'join'}" data-party-id="${escapeHtml(party.id)}" ${hosted || (!joined && party.slots < 1) ? 'disabled' : ''}>${label}</button></div></article>`; }).join('') || '<div class="empty-message">No open parties right now. Start one and bring your friends.</div>'}</div></div>`;
}

function renderSettings() {
  const profile = state.profile;
  $('#utilityView').innerHTML = `<div class="utility-wrap"><div class="utility-eyebrow">YOUR ACCOUNT</div><div class="utility-heading"><div><h1>Profile and settings</h1><p>Manage how your friends see you around Sidequest.</p></div></div><form class="modal-form profile-edit-form" id="editProfileForm"><label>Display name<input name="name" maxlength="32" value="${escapeHtml(profile.name)}" required></label><label>Username<input name="username" minlength="3" maxlength="20" pattern="[A-Za-z0-9_.]+" value="${escapeHtml(profile.username)}" required></label><label>Email address<input value="${escapeHtml(profile.email)}" disabled></label><label>About you<textarea name="bio" maxlength="120" placeholder="Games you play, what you’re into…">${escapeHtml(profile.bio || '')}</textarea></label><button class="small-primary" type="submit">Save profile</button><div class="setting-row"><span><strong>Email sign-in</strong><small>A one-time code is sent to this verified email when you sign in.</small></span><span class="game-tag">EMAIL CODE</span></div><div class="setting-row"><span><strong>Current layout</strong><small>Layout adapts for desktop, tablet, and phone. Use expand for full screen.</small></span><button class="small-primary" type="button" data-action="fullscreen">Full screen</button></div><button class="logout-button" type="button" data-action="logout">Sign out</button></form></div>`;
}

function openModal(title, html) { $('#modalTitle').textContent = title; $('#modalBody').innerHTML = html; $('#appModal').showModal(); }
function closeModal() { $('#appModal').close(); }

function openAddFriend() {
  openModal('Add a friend', `<p class="modal-copy">Add someone by their Sidequest username. You can also share yours so they can find you.</p><form class="modal-form" id="modalFriendForm"><label>Username<input name="username" placeholder="@playername" required></label><button class="modal-submit" type="submit">Add friend</button></form><div class="setting-row"><span><strong>Share your username</strong><small>@${escapeHtml(state.profile.username)}</small></span><button class="small-primary" data-action="copy-username">Copy</button></div>`);
}

async function addFriend(raw) {
  const username = String(raw).trim().replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9_.]{3,20}$/.test(username)) { showToast('Use a username with 3–20 letters, numbers, dots, or underscores'); return false; }
  if (username === state.profile.username.toLowerCase() || getFriend(username)) { showToast(username === state.profile.username.toLowerCase() ? 'That’s your own username' : 'You’re already friends'); return false; }
  try {
    const { data: person, error: profileError } = await cloudClient.from('profiles').select('id').eq('username', username).maybeSingle();
    if (profileError) throw profileError;
    if (!person) { showToast(`No Sidequest user named @${username}`); return false; }
    const [userA, userB] = [cloudUserId, person.id].sort();
    const { error } = await cloudClient.from('friendships').insert({ user_a: userA, user_b: userB });
    if (error && error.code !== '23505') throw error;
    state.friends = await loadCloudFriends(cloudUserId);
    saveState(); renderSidebar(); renderMembers(); if (currentPage === 'friends') renderFriends();
    showToast(error?.code === '23505' ? 'You’re already friends' : `@${username} added to your friends`);
    return error?.code !== '23505';
  } catch (error) { showToast(error.message || 'Could not add that friend'); return false; }
}

async function removeCloudFriend(username) {
  const friend = getFriend(username);
  if (!friend?.id) return false;
  const [userA, userB] = [cloudUserId, friend.id].sort();
  const { error } = await cloudClient.from('friendships').delete().eq('user_a', userA).eq('user_b', userB);
  if (error) throw error;
  state.friends = state.friends.filter(item => item.id !== friend.id);
  saveState(); renderFriends(); renderSidebar(); renderMembers();
  showToast(`${friend.name} removed from your friends`);
  return true;
}

function openCreateServer() {
  openModal('Create a server', `<p class="modal-copy">Start a server for your friends, your game, or your gaming community.</p><form class="modal-form" id="createServerForm"><label>Server name<input name="name" maxlength="36" placeholder="e.g. Friday Night Squad" required></label><label>Main game or interest<input name="game" maxlength="32" placeholder="e.g. Apex Legends"></label><label>Server description<textarea name="description" maxlength="130" placeholder="What will people do here?"></textarea></label><button class="modal-submit" type="submit">Create server</button></form>`);
}

function starterCategories() {
  return [
    { name: 'CHAT & UPDATES', type: 'text', channels: [
      { id: 'lobby', name: 'lobby', kind: 'text', topic: 'General chat for your squad.', messages: [] },
      { id: 'announcements', name: 'announcements', kind: 'announcement', topic: 'Important server updates.', messages: [] },
      { id: 'looking-for-group', name: 'looking-for-group', kind: 'forum', topic: 'Post a game, mode, and the squad you need.', posts: [] },
      { id: 'clips-and-highlights', name: 'clips-and-highlights', kind: 'media', topic: 'Share GIFs, clips, and screenshots.', mediaItems: [] },
      { id: 'events', name: 'game-night', kind: 'events', topic: 'Plan sessions and tournaments together.', events: [] }
    ] },
    { name: 'VOICE & STAGE', type: 'voice', channels: [
      { id: 'squad-room', name: 'Squad room', kind: 'voice', participants: [] },
      { id: 'watch-party', name: 'Watch party', kind: 'stage', participants: [] }
    ] }
  ];
}

function makeNewServer(name, game, description) {
  const id = `${slugify(name)}-${Date.now().toString(36)}`;
  const server = { id, ownerId: cloudUserId, name, short: initialsFor(name), game: game || 'Gaming server', description: description || 'A new gaming server for your people.', isPublic: false, inviteCode: `${slugify(name)}-${Math.random().toString(36).slice(2, 7)}`, categories: starterCategories(), members: [{ id: cloudUserId, username: state.profile.username, name: state.profile.name, initials: initialsFor(state.profile.name), tone: 'tone-you', role: 'Owner' }] };
  state.servers.push(server); currentServerId = id; currentChannelId = 'lobby'; currentPage = 'home'; activeDMUsername = null; saveState(); renderApp(); showToast(`${name} is ready. You’re the owner.`);
}

function openCreateChannel(type = 'text') {
  if (!getServer()) { showToast('Create or join a server first'); return; }
  if (!canManageChannels()) { showToast('Only the owner, admins, or moderators can add channels'); return; }
  const selectedType = ['text', 'announcement', 'forum', 'media', 'events', 'voice', 'stage'].includes(type) ? type : 'text';
  openModal('Create a channel', `<p class="modal-copy">Choose a channel type to give your server more ways to play and connect.</p><form class="modal-form" id="createChannelForm"><label>Channel type<select name="type"><option value="text" ${selectedType === 'text' ? 'selected' : ''}>Text chat</option><option value="announcement" ${selectedType === 'announcement' ? 'selected' : ''}>Announcements</option><option value="forum" ${selectedType === 'forum' ? 'selected' : ''}>Forum threads</option><option value="media" ${selectedType === 'media' ? 'selected' : ''}>Media & GIFs</option><option value="events" ${selectedType === 'events' ? 'selected' : ''}>Events calendar</option><option value="voice" ${selectedType === 'voice' ? 'selected' : ''}>Voice room</option><option value="stage" ${selectedType === 'stage' ? 'selected' : ''}>Stage room</option></select></label><label>Channel name<input name="name" maxlength="32" placeholder="e.g. match-planning" required></label><label>Channel description<input name="topic" maxlength="90" placeholder="What’s this channel for?"></label><button class="modal-submit" type="submit">Create channel</button></form>`);
}

function openInviteModal() {
  const server = getServer();
  if (!canManageChannels(server)) { showToast('Only the owner, admins, or moderators can invite server members'); return; }
  const invite = new URL(location.href); invite.searchParams.set('server', server.id); invite.searchParams.set('channel', 'lobby');
  const link = invite.href;
  const notInServer = state.friends.filter(friend => !server.members.some(member => member.username === friend.username));
  const friendRows = notInServer.length ? `<div class="invite-friend-list"><div class="member-group-title">INVITE YOUR FRIENDS</div>${notInServer.map(friend => `<div class="invite-friend-row"><span class="member-avatar ${escapeHtml(friend.tone)}">${escapeHtml(friend.initials)}</span><span>${escapeHtml(friend.name)}<small>@${escapeHtml(friend.username)}</small></span><button class="small-primary" data-invite-friend="${escapeHtml(friend.username)}">Invite</button></div>`).join('')}</div>` : '<p class="modal-copy">All your friends are already in this server.</p>';
  const shareLink = server.isPublic ? `<div class="invite-link-box"><input id="inviteLinkInput" readonly value="${escapeHtml(link)}"><button data-action="copy-invite">Copy public link</button></div>` : '<div class="setup-note">This server is private. Add an existing friend below to invite them.</div>';
  openModal('Invite friends', `<p class="modal-copy">Bring your friends to <strong>${escapeHtml(server.name)}</strong>. Invite an existing Sidequest friend by username${server.isPublic ? ', or share the public link with anyone.' : '.'}</p>${shareLink}${friendRows}<div class="setting-row"><span><strong>Your username</strong><small>@${escapeHtml(state.profile.username)}</small></span><button class="small-primary" data-action="copy-username">Copy</button></div>`);
}

function openCallModal(username) {
  const friend = getFriend(username) || { name: username, username, initials: initialsFor(username), tone: 'tone-d' };
  openModal(`Call ${friend.name}`, `<div class="call-preview"><i class="member-avatar ${escapeHtml(friend.tone)}">${escapeHtml(friend.initials)}</i><strong>${escapeHtml(friend.name)}</strong><small>@${escapeHtml(friend.username)}</small><p class="prototype-note">Live audio calling is not connected to this public build yet. A voice provider must be configured before inviting people to use calls.</p></div>`);
}

function openShareModal() {
  const server = getServer();
  if (server.ownerId !== cloudUserId && currentRole(server) !== 'Owner') { showToast('Only the server owner can publish its community listing'); return; }
  openModal('Share server with the community', `<p class="modal-copy">Publish this server so people can discover it. Anyone who joins from the listing can see the description and server activity.</p><form class="modal-form" id="shareServerForm"><label>Community description<textarea name="description" maxlength="160" placeholder="Tell players what makes this server worth joining">${escapeHtml(server.description || '')}</textarea></label><label>Game or category<input name="game" maxlength="32" value="${escapeHtml(server.game || '')}" placeholder="e.g. Minecraft"></label><div class="setting-row"><span><strong>List this server in discovery</strong><small>Anyone can find and join it from Discover.</small></span><button class="toggle ${server.isPublic ? 'on' : ''}" type="button" data-action="toggle-publish" aria-pressed="${server.isPublic}"></button></div><button class="modal-submit" type="submit">${server.isPublic ? 'Update community listing' : 'Share server'}</button></form>`);
}

function openServerSettings() {
  const server = getServer();
  if (!server) { showToast('Create or join a server first'); return; }
  if (!server.members.some(member => member.username === state.profile.username && ['Owner', 'Admin'].includes(member.role))) { showToast('Only the owner or an admin can manage members'); return; }
  const memberRows = server.members.map(member => `<tr data-role-row="${escapeHtml(member.username)}"><td><span class="role-member"><i class="member-avatar ${escapeHtml(member.tone || 'tone-d')}">${escapeHtml(member.initials || initialsFor(member.name))}</i><span>${escapeHtml(member.name)}<br><small>@${escapeHtml(member.username)}</small></span></span></td><td>${member.role === 'Owner' ? '<span class="protected-owner">OWNER</span>' : `<select class="role-select" data-role-user="${escapeHtml(member.username)}" aria-label="Role for ${escapeHtml(member.name)}"><option ${member.role === 'Member' ? 'selected' : ''}>Member</option><option ${member.role === 'Moderator' ? 'selected' : ''}>Moderator</option><option ${member.role === 'Admin' ? 'selected' : ''}>Admin</option><option ${member.role === 'Owner' ? 'selected' : ''}>Owner</option></select>`}</td><td>${member.role === 'Owner' || member.username === state.profile.username ? '<span class="protected-owner">Protected</span>' : `<button class="remove-member" data-remove-member="${escapeHtml(member.username)}">Remove</button>`}</td></tr>`).join('');
  const listingControl = server.ownerId === cloudUserId || currentRole(server) === 'Owner' ? `<div class="setting-row"><span><strong>Share server with community</strong><small>${server.isPublic ? 'Your server is listed in Discover.' : 'Let players find your server in Discover.'}</small></span><button class="small-primary" data-action="share-server">${server.isPublic ? 'Edit listing' : 'Publish'}</button></div>` : '';
  openModal('Server settings and members', `<p class="modal-copy">Manage who can help run <strong>${escapeHtml(server.name)}</strong>. The owner has full control; admins and moderators can help manage the server.</p><div class="members-heading"><strong>MEMBERS</strong><span>${server.members.length} total</span></div><table class="role-table"><thead><tr><th>MEMBER</th><th>ROLE</th><th>ACTION</th></tr></thead><tbody>${memberRows}</tbody></table>${listingControl}`);
}

function openServerMenu() {
  const server = getServer();
  if (!server) { openCreateServer(); return; }
  const mayManage = server.members.some(member => member.username === state.profile.username && ['Owner', 'Admin'].includes(member.role));
  const canPublish = server.ownerId === cloudUserId || currentRole(server) === 'Owner';
  const canInvite = canManageChannels(server);
  openModal(server.name, `<div class="modal-action-list">${mayManage ? '<button data-action="server-settings">Manage members and roles <span>→</span></button>' : ''}${canManageChannels(server) ? '<button data-action="create-channel" data-create-type="any">Add a channel <span>+</span></button>' : ''}${canPublish ? '<button data-action="share-server">Share with community <span>↗</span></button>' : ''}${canInvite ? '<button data-action="invite">Invite friends <span>↗</span></button>' : ''}</div>`);
}

async function removeServerMember(server, member) {
  if (!member?.id || member.role === 'Owner') return;
  const { error } = await cloudClient.from('server_members').delete().eq('server_id', server.id).eq('user_id', member.id);
  if (error) throw error;
  server.members = server.members.filter(item => item.id !== member.id);
  server.categories.forEach(category => category.channels.forEach(channel => { channel.participants = (channel.participants || []).filter(username => username !== member.username); }));
  saveState(); renderSidebar(); closeModal(); renderMembers(); openServerSettings(); showToast(`${member.name} removed from the server`);
}

async function updateServerMemberRole(server, member, nextRole) {
  if (!member?.id || member.role === 'Owner') return;
  const previousOwner = server.members.find(item => item.role === 'Owner');
  if (nextRole === 'Owner' && (currentRole(server) !== 'Owner' || !previousOwner)) throw new Error('Only the current owner can transfer ownership.');
  if (nextRole === 'Owner' && previousOwner?.id) {
    const { error } = await cloudClient.rpc('transfer_server_owner', { target_server_id: server.id, target_user_id: member.id });
    if (error) throw error;
    previousOwner.role = 'Admin'; server.ownerId = member.id;
  } else {
    const { error } = await cloudClient.from('server_members').update({ role: nextRole }).eq('server_id', server.id).eq('user_id', member.id);
    if (error) throw error;
  }
  member.role = nextRole;
  saveState(); renderSidebar(); renderMembers(); closeModal(); openServerSettings(); showToast(`${member.name} is now ${member.role}`);
}

function openProfileMenu() {
  openModal('Your profile', `<div class="profile-modal-head"><i class="member-avatar tone-you">${escapeHtml(initialsFor(state.profile.name))}</i><span><strong>${escapeHtml(state.profile.name)}</strong><small>@${escapeHtml(state.profile.username)}</small></span></div><p class="modal-copy">${escapeHtml(state.profile.bio || 'Add a short profile so your friends know what you play.')}</p><div class="modal-action-list"><button data-page="settings">Edit profile <span>→</span></button><button data-action="logout">Sign out <span>↗</span></button></div>`);
}

function createPartyForm() {
  openModal('Start a party', `<form class="modal-form" id="createPartyForm"><label>Game<input name="game" maxlength="32" placeholder="e.g. Rocket League" required></label><label>Party title<input name="title" maxlength="50" placeholder="e.g. Casual games, good vibes" required></label><label>What are you looking for?<textarea name="description" maxlength="140" placeholder="Add a little detail for people joining"></textarea></label><label>Open spots<select name="slots"><option>1</option><option>2</option><option>3</option><option>4</option></select></label><button class="modal-submit" type="submit">Post party</button></form>`);
}

async function joinServer(id) {
  let server = state.servers.find(item => item.id === id);
  if (!server) {
    try {
      const { error: joinError } = await cloudClient.rpc('join_public_server', { target_server_id: id });
      if (joinError) throw joinError;
      const { data, error } = await cloudClient.from('server_data').select('id, owner_id, is_public, data').eq('id', id).single();
      if (error) throw error;
      server = { ...data.data, id: data.id, ownerId: data.owner_id, isPublic: data.is_public, members: await loadCloudServerMembers(id) };
      await loadCloudServerMessages(server);
      await loadCloudServerActivity(server);
      state.servers.push(server);
    } catch (error) { showToast(error.message || 'Could not join that server'); return; }
  }
  currentServerId = server.id; currentChannelId = server.categories[0].channels[0].id; currentPage = 'home'; activeDMUsername = null; subscribeToServerMessages(server.id); saveState(); closeModal(); renderApp(); showToast(`Joined ${server.name}`);
}

function openServerInfo(id) {
  const server = state.servers.find(item => item.id === id) || state.communityServers?.find(item => item.id === id);
  if (!server) return;
  openModal(server.name, `<p class="modal-copy">${escapeHtml(server.description || 'A gaming community for your people.')}</p><div class="setting-row"><span><strong>${escapeHtml(server.game || 'Gaming server')}</strong><small>${Number(server.members?.length || server.members || 0).toLocaleString()} members · public community</small></span><span class="game-tag">OPEN</span></div><button class="modal-submit" data-join-server="${escapeHtml(server.id)}">${state.servers.some(item => item.id === id) ? 'Open server' : 'Join server'}</button>`);
}

function openDM(username) {
  const friend = getFriend(username);
  if (!friend) return;
  activeDMUsername = friend.username; currentPage = 'dm'; saveState(); renderServerRail(); renderSidebar(); renderMembers(); renderStage();
  subscribeToDirectMessages(friend);
  loadDirectMessages(friend).catch(error => showToast(`Could not load this chat: ${error.message}`));
  if (window.matchMedia('(max-width: 760px)').matches) closeSidebar();
}

function selectChannel(id) {
  const channel = getChannels().find(item => item.id === id);
  if (!channel) return;
  currentChannelId = id; currentPage = 'home'; activeDMUsername = null; subscribeToServerMessages(currentServerId); saveState(); renderServerRail(); renderSidebar(); decorateChannels(); renderMembers(); renderStage();
  if (window.matchMedia('(max-width: 760px)').matches) closeSidebar();
}

function switchPage(page) {
  currentPage = page;
  if (page === 'home') { activeDMUsername = null; if (!getChannels().some(channel => channel.id === currentChannelId)) currentChannelId = getChannels().find(channel => channel.categoryType === 'text')?.id; }
  renderServerRail(); renderSidebar(); decorateChannels(); renderMembers(); renderStage();
  if (window.matchMedia('(max-width: 760px)').matches) closeSidebar();
}

async function persistServerMessage(server, channel, message) {
  const { data, error } = await cloudClient.from('server_messages').insert({
    server_id: server.id,
    channel_id: channel.id,
    user_id: cloudUserId,
    username: state.profile.username,
    display_name: state.profile.name,
    content: message.text,
    payload: message.embed ? { embed: message.embed } : {}
  }).select('id, server_id, channel_id, user_id, username, display_name, content, payload, created_at').single();
  if (error) throw error;
  return localMessageFromRow(data);
}

async function sendMessage(value) {
  const text = value.trim(); if (!text) return;
  const message = { user: state.profile.name, username: state.profile.username, initials: initialsFor(state.profile.name), tone: 'tone-you', time: new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(new Date()), text };
  if (currentPage === 'dm' && activeDMUsername) {
    const friend = getFriend(activeDMUsername);
    if (!friend) { showToast('This friend is no longer available'); return; }
    let savedMessage;
    try { savedMessage = await persistDirectMessage(friend, message); }
    catch (error) { showToast(error.message || 'Message could not be sent'); return; }
    state.dmMessages[activeDMUsername] ||= [];
    if (!state.dmMessages[activeDMUsername].some(item => item.id === savedMessage.id)) state.dmMessages[activeDMUsername].push(savedMessage);
  } else {
    const active = getChannel();
    if (!active || active.categoryType !== 'text') { showToast('Choose a text channel to send a message'); return; }
    const channel = getServer().categories.flatMap(category => category.channels).find(item => item.id === currentChannelId);
    try { channel.messages ||= []; channel.messages.push(await persistServerMessage(getServer(), channel, message)); }
    catch (error) { showToast(error.message || 'Message could not be sent'); return; }
  }
  saveState(); renderStage(); $('#messageInput').value = ''; $('#messageInput').focus();
}

const gifPack = [
  { title: 'GG', icon: 'GG', style: 'gif-violet' }, { title: 'Clutch', icon: '1HP', style: 'gif-green' },
  { title: 'Let’s go', icon: 'GO!', style: 'gif-orange' }, { title: 'No way', icon: '?!', style: 'gif-blue' },
  { title: 'Big win', icon: 'W', style: 'gif-pink' }, { title: 'RIP', icon: 'RIP', style: 'gif-slate' }
];

function openGifPicker() {
  openModal('Pick a GIF', `<p class="modal-copy">Choose an animated reaction to share in chat.</p><input class="dark-input gif-search" id="gifSearch" placeholder="Search GIFs"><div class="gif-grid">${gifPack.map(gif => `<button class="gif-choice" data-gif="${escapeHtml(gif.title)}" data-gif-search="${escapeHtml(gif.title.toLowerCase())}"><span class="gif-preview ${gif.style}"><b>${escapeHtml(gif.icon)}</b><i></i></span><small>${escapeHtml(gif.title)}</small></button>`).join('')}</div>`);
  $('#gifSearch').addEventListener('input', event => { const value = event.target.value.toLowerCase(); $$('.gif-choice').forEach(card => card.hidden = value && !card.dataset.gifSearch.includes(value)); });
}

async function sendGif(title) {
  const gif = gifPack.find(item => item.title === title) || gifPack[0];
  const message = { user: state.profile.name, username: state.profile.username, initials: initialsFor(state.profile.name), tone: 'tone-you', time: new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(new Date()), text: `Shared a GIF: ${gif.title}`, embed: { type: 'gif', title: gif.title, subtitle: 'Sidequest GIF reaction', icon: gif.icon, style: gif.style } };
  if (currentPage === 'dm' && activeDMUsername) {
    const friend = getFriend(activeDMUsername);
    if (!friend) { showToast('This friend is no longer available'); return; }
    try { const savedMessage = await persistDirectMessage(friend, message); state.dmMessages[activeDMUsername] ||= []; state.dmMessages[activeDMUsername].push(savedMessage); }
    catch (error) { showToast(error.message || 'GIF could not be sent'); return; }
  }
  else {
    const channel = getServer()?.categories.flatMap(category => category.channels).find(item => item.id === currentChannelId);
    if (!channel) { showToast('Join a server before sharing a GIF'); return; }
    try {
      const serverMessage = await persistServerMessage(getServer(), channel, message);
      channel.messages ||= []; channel.messages.push(serverMessage);
    } catch (error) { showToast(error.message || 'GIF could not be sent'); return; }
  }
  saveState(); closeModal(); renderStage(); showToast('GIF shared');
}

function mutableChannel(id) {
  return getServer()?.categories.flatMap(category => category.channels).find(channel => channel.id === id);
}

function openEditChannel(id) {
  if (!canManageChannels()) { showToast('Only the owner, admins, or moderators can edit channels'); return; }
  const channel = mutableChannel(id);
  if (!channel) return;
  openModal('Edit channel', `<form class="modal-form" id="editChannelForm"><input type="hidden" name="id" value="${escapeHtml(id)}"><label>Channel name<input name="name" maxlength="32" value="${escapeHtml(channel.name)}" required></label><label>Channel description<input name="topic" maxlength="90" value="${escapeHtml(channel.topic || '')}" placeholder="What’s this channel for?"></label><button class="modal-submit" type="submit">Save channel</button></form>`);
}

function duplicateChannel(id) {
  const original = mutableChannel(id); const server = getServer();
  if (!canManageChannels(server)) { showToast('Only the owner, admins, or moderators can add channels'); return; }
  if (!original || !server) return;
  const category = server.categories.find(item => item.channels.some(channel => channel.id === id));
  const copy = clone(original); copy.id = `${slugify(original.name)}-copy-${Date.now().toString(36)}`; copy.name = `${original.name} copy`;
  copy.messages = []; copy.posts = []; copy.mediaItems = []; copy.events = []; copy.participants = [];
  category.channels.push(copy); saveState(); renderApp(); showToast(`${copy.name} created`);
}

async function deleteChannel(id) {
  const server = getServer(); if (!server) return;
  if (!canManageChannels(server)) { showToast('Only the owner, admins, or moderators can delete channels'); return; }
  const category = server.categories.find(item => item.channels.some(channel => channel.id === id));
  const channel = mutableChannel(id);
  if (!category || !channel) return;
  if (!window.confirm(`Delete #${channel.name}? This removes the channel’s messages, discussions, and events from the server.`)) return;
  const cleanup = await Promise.all([
    cloudClient.from('server_messages').delete().eq('server_id', server.id).eq('channel_id', id),
    cloudClient.from('server_forum_posts').delete().eq('server_id', server.id).eq('channel_id', id),
    cloudClient.from('server_events').delete().eq('server_id', server.id).eq('channel_id', id)
  ]);
  const failure = cleanup.find(result => result.error)?.error;
  if (failure) { showToast(`Could not clear channel content: ${failure.message}`); return; }
  category.channels = category.channels.filter(item => item.id !== id);
  if (currentChannelId === id) currentChannelId = getChannels(server).find(item => item.categoryType === 'text')?.id || getChannels(server)[0]?.id || '';
  saveState(); renderApp(); showToast(`${channel.name} deleted`);
}

function openForumPostForm() {
  openModal('Start a discussion', `<form class="modal-form" id="forumPostForm"><label>Post title<input name="title" maxlength="70" placeholder="What do you want to talk about?" required></label><label>Details<textarea name="body" maxlength="600" placeholder="Add context, game, mode, or the players you need…"></textarea></label><button class="modal-submit" type="submit">Post to forum</button></form>`);
}

function openEventForm() {
  openModal('Schedule a server event', `<form class="modal-form" id="eventForm"><label>Event name<input name="title" maxlength="60" placeholder="e.g. Saturday co-op night" required></label><label>Game<input name="game" maxlength="36" placeholder="e.g. Helldivers 2"></label><label>Date and time<input name="when" type="datetime-local" required></label><button class="modal-submit" type="submit">Schedule event</button></form>`);
}

$('#channelList').addEventListener('contextmenu', event => {
  const row = event.target.closest('.channel-row[data-channel]');
  if (!row || row.dataset.channelType !== 'text') return;
  event.preventDefault();
  const menu = $('#channelContextMenu'); menu.dataset.channel = row.dataset.channel;
  const x = Math.min(event.clientX, window.innerWidth - 190);
  const y = Math.min(event.clientY, window.innerHeight - 186);
  menu.style.left = `${Math.max(8, x)}px`; menu.style.top = `${Math.max(8, y)}px`; menu.hidden = false;
});

window.addEventListener('resize', () => { $('#channelContextMenu').hidden = true; });

function closeSidebar() { $('#channelSidebar').classList.remove('open'); $('#drawerScrim').classList.remove('open'); }
function toggleFullscreen() { if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => showToast('Full screen is not available here')); else document.exitFullscreen?.(); }

$('#emailForm').addEventListener('submit', async event => {
  event.preventDefault(); const email = $('#emailInput').value.trim().toLowerCase();
  const button = $('button[type="submit"]', event.currentTarget); button.disabled = true; button.textContent = 'Sending code…';
  try {
    const { error } = await cloudClient.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: `${location.origin}${location.pathname}` } });
    if (error) throw error;
    setAuthStatus('Code sent. Check your inbox and enter the six-digit code.'); verificationForm(email, 'login');
  }
  catch (error) { setAuthStatus(error.message, true); }
  finally { button.disabled = false; button.innerHTML = 'Email me a sign-in code <span>→</span>'; }
});
$('#authModalClose').addEventListener('click', () => $('#authDialog').close());
$('#authDialog').addEventListener('click', event => { if (event.target === $('#authDialog')) $('#authDialog').close(); });

$('#messageForm').addEventListener('submit', event => { event.preventDefault(); sendMessage($('#messageInput').value); });
$('#modalClose').addEventListener('click', closeModal);
$('#appModal').addEventListener('click', event => { if (event.target === $('#appModal')) closeModal(); });
$('#mobileMenu').addEventListener('click', () => { $('#channelSidebar').classList.toggle('open'); $('#drawerScrim').classList.toggle('open'); });
$('#drawerScrim').addEventListener('click', closeSidebar);

document.addEventListener('click', event => {
  const resendButton = event.target.closest('[data-resend-email]');
  if (resendButton) {
    const email = resendButton.dataset.resendEmail;
    const purpose = resendButton.dataset.resendPurpose;
    resendButton.disabled = true;
    cloudClient.auth.signInWithOtp({ email, options: { shouldCreateUser: purpose === 'signup', emailRedirectTo: `${location.origin}${location.pathname}` } })
      .then(({ error }) => { if (error) throw error; showToast('A new code is on its way'); })
      .catch(error => showToast(error.message))
      .finally(() => { if (resendButton.isConnected) resendButton.disabled = false; });
    return;
  }
  const contextAction = event.target.closest('[data-context-action]');
  if (contextAction) {
    const id = $('#channelContextMenu').dataset.channel; $('#channelContextMenu').hidden = true;
    if (contextAction.dataset.contextAction === 'edit') openEditChannel(id);
    else if (contextAction.dataset.contextAction === 'duplicate') duplicateChannel(id);
    else if (contextAction.dataset.contextAction === 'delete') deleteChannel(id).catch(error => showToast(error.message || 'Could not delete this channel'));
    else if (contextAction.dataset.contextAction === 'copy') {
      if (!getServer()?.isPublic) { showToast('Publish this server before sharing a channel link.'); return; }
      const url = new URL(location.href); url.searchParams.set('server', getServer()?.id || ''); url.searchParams.set('channel', id);
      const clipboard = navigator.clipboard; if (clipboard?.writeText) clipboard.writeText(url.href).then(() => showToast('Channel link copied')).catch(() => showToast(url.href)); else showToast(url.href);
    }
    return;
  }
  if (!event.target.closest('#channelContextMenu')) $('#channelContextMenu').hidden = true;
  const page = event.target.closest('[data-page]');
  if (page) { event.preventDefault(); switchPage(page.dataset.page); if ($('#appModal').open) closeModal(); return; }
  const serverButton = event.target.closest('[data-server]');
  if (serverButton) { currentServerId = serverButton.dataset.server; currentPage = 'home'; activeDMUsername = null; currentChannelId = getChannels().find(channel => channel.categoryType === 'text')?.id; subscribeToServerMessages(currentServerId); renderApp(); if (window.matchMedia('(max-width: 760px)').matches) closeSidebar(); return; }
  const channel = event.target.closest('[data-channel]');
  if (channel) { selectChannel(channel.dataset.channel); return; }
  const dm = event.target.closest('[data-dm]');
  if (dm) { openDM(dm.dataset.dm); return; }
  const createType = event.target.closest('[data-create-type]');
  if (createType) { openCreateChannel(createType.dataset.createType); return; }
  const joinServerButton = event.target.closest('[data-join-server]');
  if (joinServerButton) { joinServer(joinServerButton.dataset.joinServer); return; }
  const serverInfo = event.target.closest('[data-server-info]');
  if (serverInfo) { openServerInfo(serverInfo.dataset.serverInfo); return; }
  const partyAction = event.target.closest('[data-party-action]');
  if (partyAction) {
    const task = partyAction.dataset.partyAction === 'leave' ? leaveGamingParty : joinGamingParty;
    task(partyAction.dataset.partyId).catch(error => showToast(error.message || 'Could not update that party'));
    return;
  }
  const gifChoice = event.target.closest('[data-gif]');
  if (gifChoice) { sendGif(gifChoice.dataset.gif); return; }
  const rsvp = event.target.closest('[data-event-rsvp]');
  if (rsvp) { toggleEventRsvp(rsvp.dataset.eventRsvp).catch(error => showToast(error.message || 'Could not update your RSVP')); return; }
  const openPost = event.target.closest('[data-open-post]');
  if (openPost) { const post = mutableChannel(currentChannelId)?.posts?.find(item => item.id === openPost.dataset.openPost); if (post) { const replies = post.replyItems || []; openModal(post.title, `<p class="modal-copy">Posted by ${escapeHtml(post.author)}</p><div class="thread-body">${escapeHtml(post.body || 'No extra details.')}</div><div class="thread-replies" id="threadReplies">${replies.map(reply => `<p><strong>${escapeHtml(reply.author)}</strong> ${escapeHtml(reply.text)}</p>`).join('') || 'No replies yet.'}</div><form class="friends-toolbar thread-reply-form" id="threadReplyForm"><input class="dark-input" name="reply" placeholder="Reply to this discussion" required><button class="small-primary" type="submit">Reply</button></form>`); $('#threadReplyForm').dataset.postId = post.id; } return; }
  const removeFriend = event.target.closest('[data-remove-friend]');
  if (removeFriend) { const friend = getFriend(removeFriend.dataset.removeFriend); if (friend && window.confirm(`Remove ${friend.name} from your friends?`)) removeCloudFriend(friend.username).catch(error => showToast(error.message)); return; }
  const removeMember = event.target.closest('[data-remove-member]');
  if (removeMember) { const server = getServer(); const member = server.members.find(item => item.username === removeMember.dataset.removeMember); if (member && member.role !== 'Owner' && window.confirm(`Remove ${member.name} from this server?`)) removeServerMember(server, member).catch(error => showToast(error.message)); return; }
  const addFriendButton = event.target.closest('[data-action="add-friend"]');
  if (addFriendButton) { openAddFriend(); return; }
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (!action) return;
  switch (action) {
    case 'create-server': closeModal(); openCreateServer(); break;
    case 'server-menu': openServerMenu(); break;
    case 'server-settings': openServerSettings(); break;
    case 'create-channel': openCreateChannel(event.target.closest('[data-create-type]')?.dataset.createType || 'text'); break;
    case 'invite': openInviteModal(); break;
    case 'share-server': closeModal(); openShareModal(); break;
    case 'toggle-members': $('#membersPanel').classList.toggle('open'); break;
    case 'fullscreen': toggleFullscreen(); break;
    case 'user-menu': openProfileMenu(); break;
    case 'logout': cloudClient.auth.signOut().finally(() => { clearTimeout(cloudSaveTimer); if (liveMessageChannel) cloudClient.removeChannel(liveMessageChannel); if (liveDMChannel) cloudClient.removeChannel(liveDMChannel); if (livePartyChannel) cloudClient.removeChannel(livePartyChannel); liveMessageChannel = null; liveMessageServerId = null; liveDMChannel = null; activeDMProfileId = null; livePartyChannel = null; cloudUserId = null; storageKey = ''; state = clone(defaultState); renderAuth(); $('#emailInput').value = ''; setAuthStatus('You’re signed out. Sign in with your email to continue.'); }); closeModal(); break;
    case 'open-signup': openSignupDialog(); break;
    case 'close-auth': $('#authDialog').close(); break;
    case 'copy-invite': { const clipboard = navigator.clipboard; if (clipboard?.writeText) clipboard.writeText($('#inviteLinkInput')?.value || '').then(() => showToast('Invite link copied')).catch(() => showToast('Invite link is ready to share')); else showToast('Invite link is ready to share'); break; }
    case 'copy-username': { const clipboard = navigator.clipboard; if (clipboard?.writeText) clipboard.writeText(`@${state.profile.username}`).then(() => showToast('Username copied')).catch(() => showToast(`Your username is @${state.profile.username}`)); else showToast(`Your username is @${state.profile.username}`); break; }
    case 'toggle-publish': { const button = event.target.closest('button'); const on = button.classList.toggle('on'); button.setAttribute('aria-pressed', String(on)); break; }
    case 'add-friend': openAddFriend(); break;
    case 'start-call': { const username = currentPage === 'dm' && activeDMUsername ? activeDMUsername : state.friends[0]?.username; if (username) openCallModal(username); else showToast('Add a friend before starting a call'); break; }
    case 'call-friend': openCallModal(event.target.closest('[data-call-friend]').dataset.callFriend); break;
    case 'create-party': createPartyForm(); break;
    case 'party-search': { const query = ($('#partySearch')?.value || '').trim().toLowerCase(); $$('.party-card').forEach(card => card.hidden = query && !card.dataset.partyGame.includes(query)); break; }
    case 'server-search': { const query = ($('#serverSearch')?.value || '').trim().toLowerCase(); $$('[data-search-card]').forEach(card => card.hidden = query && !card.dataset.searchCard.includes(query)); break; }
    case 'attach': openModal('File sharing', '<p class="modal-copy">Image and video storage is not connected yet. You can share built-in animated gaming reactions with the GIF button.</p>'); break;
    case 'gif': openGifPicker(); break;
    case 'emoji': $('#messageInput').value += ' 🙂'; $('#messageInput').focus(); break;
    case 'create-forum-post': openForumPostForm(); break;
    case 'create-event': openEventForm(); break;
    case 'message-react': showToast('Reacted to message'); break;
    case 'message-reply': $('#messageInput').focus(); break;
    case 'message-more': showToast('Message options'); break;
    default: break;
  }
});

document.addEventListener('submit', event => {
  if (event.target.id === 'signupForm') {
    event.preventDefault(); const data = new FormData(event.target); const email = String(data.get('email')).trim().toLowerCase();
    const details = { displayName: String(data.get('displayName')).trim(), username: String(data.get('username')).trim().toLowerCase(), bio: String(data.get('bio') || '').trim() };
    const button = $('button[type="submit"]', event.target); const label = $('#signupError'); button.disabled = true; button.textContent = 'Checking username…';
    cloudClient.rpc('is_username_available', { candidate_username: details.username })
      .then(({ data: available, error }) => { if (error) throw error; if (!available) throw new Error('That username is already taken. Choose another one.'); button.textContent = 'Sending code…'; return cloudClient.auth.signInWithOtp({ email, options: { shouldCreateUser: true, data: { username: details.username, display_name: details.displayName, bio: details.bio }, emailRedirectTo: `${location.origin}${location.pathname}` } }); })
      .then(({ error }) => { if (error) throw error; verificationForm(email, 'signup', details); })
      .catch(error => { if (label) label.textContent = error.message; })
      .finally(() => { if (button.isConnected) { button.disabled = false; button.textContent = 'Send verification code'; } });
    return;
  }
  if (event.target.id === 'verifyCodeForm') {
    event.preventDefault(); const data = new FormData(event.target); const payload = Object.fromEntries(data.entries());
    const button = $('button[type="submit"]', event.target); const errorBox = $('#verifyError'); button.disabled = true; button.textContent = 'Verifying…';
    cloudClient.auth.verifyOtp({ email: payload.email, token: payload.code, type: 'email' })
      .then(async ({ data, error }) => { if (error) throw error; await activateUser(data.user); })
      .catch(error => { if (errorBox) errorBox.textContent = error.message; })
      .finally(() => { if (button.isConnected) { button.disabled = false; button.textContent = `Verify and ${payload.purpose === 'signup' ? 'create account' : 'sign in'}`; } });
    return;
  }
  if (event.target.id === 'editChannelForm') {
    event.preventDefault(); const data = new FormData(event.target); const channel = mutableChannel(String(data.get('id')));
    if (!channel) return;
    channel.name = String(data.get('name')).trim(); channel.topic = String(data.get('topic') || '').trim();
    saveState(); closeModal(); renderApp(); showToast('Channel updated'); return;
  }
  if (event.target.id === 'forumPostForm') {
    event.preventDefault(); const data = new FormData(event.target); const channel = mutableChannel(currentChannelId);
    if (!channel || channel.kind !== 'forum') return;
    const button = $('button[type="submit"]', event.target); button.disabled = true;
    cloudClient.from('server_forum_posts').insert({ server_id: getServer().id, channel_id: channel.id, author_id: cloudUserId, title: String(data.get('title')).trim(), body: String(data.get('body') || '').trim() })
      .then(async ({ error }) => { if (error) throw error; await loadCloudServerActivity(getServer()); closeModal(); renderStage(); showToast('Discussion posted to the server'); })
      .catch(error => showToast(error.message || 'Could not post this discussion'))
      .finally(() => { if (button.isConnected) button.disabled = false; });
    return;
  }
  if (event.target.id === 'eventForm') {
    event.preventDefault(); const data = new FormData(event.target); const channel = mutableChannel(currentChannelId);
    if (!channel || channel.kind !== 'events') return;
    const button = $('button[type="submit"]', event.target); button.disabled = true;
    cloudClient.from('server_events').insert({ server_id: getServer().id, channel_id: channel.id, author_id: cloudUserId, title: String(data.get('title')).trim(), game: String(data.get('game') || '').trim(), starts_at: new Date(String(data.get('when'))).toISOString() })
      .then(async ({ error }) => { if (error) throw error; await loadCloudServerActivity(getServer()); closeModal(); renderStage(); showToast('Event scheduled for the server'); })
      .catch(error => showToast(error.message || 'Could not schedule this event'))
      .finally(() => { if (button.isConnected) button.disabled = false; });
    return;
  }
  if (event.target.id === 'threadReplyForm') {
    event.preventDefault(); const post = mutableChannel(currentChannelId)?.posts?.find(item => item.id === event.target.dataset.postId);
    if (post) {
      const data = new FormData(event.target); const button = $('button[type="submit"]', event.target); button.disabled = true;
      cloudClient.from('server_forum_replies').insert({ server_id: getServer().id, post_id: post.id, author_id: cloudUserId, body: String(data.get('reply')).trim() })
        .then(async ({ error }) => { if (error) throw error; await loadCloudServerActivity(getServer()); const updated = mutableChannel(currentChannelId)?.posts?.find(item => item.id === post.id); $('#threadReplies').innerHTML = updated?.replyItems.map(reply => `<p><strong>${escapeHtml(reply.author)}</strong> ${escapeHtml(reply.text)}</p>`).join('') || 'No replies yet.'; showToast('Reply added to the server'); event.target.reset(); })
        .catch(error => showToast(error.message || 'Could not add this reply'))
        .finally(() => { if (button.isConnected) button.disabled = false; });
    }
    return;
  }
  if (event.target.id === 'friendAddForm' || event.target.id === 'modalFriendForm') {
    event.preventDefault(); const data = new FormData(event.target); const button = $('button[type="submit"]', event.target); button.disabled = true;
    addFriend(data.get('username')).then(added => { if (added) { closeModal(); if (currentPage === 'friends') renderFriends(); } }).finally(() => { if (button.isConnected) button.disabled = false; });
  }
  if (event.target.id === 'createServerForm') { event.preventDefault(); const data = new FormData(event.target); makeNewServer(String(data.get('name')).trim(), String(data.get('game')).trim(), String(data.get('description')).trim()); closeModal(); }
  if (event.target.id === 'createChannelForm') {
    event.preventDefault(); const data = new FormData(event.target); const name = slugify(data.get('name')); const type = String(data.get('type') || 'text'); const server = getServer();
    if (getChannels(server).some(channel => channel.id === name)) { showToast('That channel name is already in use'); return; }
    const family = ['voice', 'stage'].includes(type) ? 'voice' : 'text';
    const category = server.categories.find(item => item.type === family) || server.categories[0];
    const channel = family === 'voice'
      ? { id: name, name: String(data.get('name')).trim(), kind: type, participants: [] }
      : { id: name, name, kind: type, topic: String(data.get('topic') || '').trim() || `${type} channel in ${server.name}.`, messages: [], posts: [], mediaItems: [], events: [] };
    category.channels.push(channel); currentChannelId = channel.id; currentPage = 'home'; closeModal(); saveState(); renderApp(); showToast(`${type === 'voice' ? 'Voice room' : type === 'stage' ? 'Stage room' : 'Channel'} created`);
  }
  if (event.target.id === 'shareServerForm') {
    event.preventDefault(); const server = getServer(); const data = new FormData(event.target); server.description = String(data.get('description') || '').trim(); server.game = String(data.get('game') || '').trim() || 'Gaming server'; server.isPublic = Boolean($('.toggle', event.target)?.classList.contains('on'));
    state.communityServers ||= [];
    state.communityServers = state.communityServers.filter(item => item.id !== server.id);
    if (server.isPublic) state.communityServers.unshift({ id: server.id, name: server.name, short: server.short, game: server.game, description: server.description, members: server.members.length });
    saveState(); closeModal(); showToast(server.isPublic ? 'Server shared with the community' : 'Server listing removed');
  }
  if (event.target.id === 'createPartyForm') {
    event.preventDefault(); const data = new FormData(event.target); const button = $('button[type="submit"]', event.target); button.disabled = true;
    const spots = Number(data.get('slots'));
    cloudClient.from('gaming_parties').insert({ host_id: cloudUserId, game: String(data.get('game')).trim(), title: String(data.get('title')).trim(), description: String(data.get('description') || '').trim(), slots: spots, capacity: spots })
      .then(async ({ error }) => { if (error) throw error; state.parties = await loadCloudParties(); closeModal(); renderParties(); showToast('Your party is open to the community'); })
      .catch(error => showToast(error.message || 'Could not open your party'))
      .finally(() => { if (button.isConnected) button.disabled = false; });
  }
  if (event.target.id === 'editProfileForm') {
    event.preventDefault(); const data = new FormData(event.target); const username = String(data.get('username')).trim().toLowerCase();
    const button = $('button[type="submit"]', event.target); button.disabled = true;
    cloudClient.from('profiles').update({ username, display_name: String(data.get('name')).trim(), bio: String(data.get('bio') || '').trim() }).eq('id', cloudUserId).select('id, username, display_name, bio').single()
      .then(({ data: profile, error }) => {
        if (error) throw error;
        const oldUsername = state.profile.username;
        state.profile = { id: profile.id, email: state.profile.email, username: profile.username, name: profile.display_name, bio: profile.bio || '' };
        state.servers.forEach(server => server.members.forEach(member => { if (member.username === oldUsername) { member.username = username; member.name = state.profile.name; member.initials = initialsFor(state.profile.name); } }));
        saveState(); renderApp(); showToast('Profile updated');
      })
      .catch(error => showToast(error.message))
      .finally(() => { if (button.isConnected) button.disabled = false; });
  }
});

document.addEventListener('change', event => {
  const select = event.target.closest('[data-role-user]');
  if (!select) return;
  const server = getServer();
  const member = server.members.find(item => item.username === select.dataset.roleUser);
  if (member && member.role !== 'Owner') {
    const nextRole = select.value; select.disabled = true;
    updateServerMemberRole(server, member, nextRole).catch(error => { select.value = member.role; showToast(error.message); }).finally(() => { if (select.isConnected) select.disabled = false; });
  }
});

document.addEventListener('click', event => {
  const reaction = event.target.closest('[data-reaction]');
  if (reaction) { reaction.classList.toggle('selected'); return; }
  const addReaction = event.target.closest('[data-add-reaction]');
  if (addReaction) { showToast(`Reacted with ${addReaction.dataset.addReaction}`); return; }
  const inviteFriend = event.target.closest('[data-invite-friend]');
  if (inviteFriend) {
    const friend = getFriend(inviteFriend.dataset.inviteFriend); const server = getServer();
    if (friend && !server.members.some(member => member.username === friend.username)) {
      cloudClient.rpc('invite_server_member', { target_server_id: server.id, target_user_id: friend.id })
        .then(async ({ error }) => { if (error) throw error; server.members = await loadCloudServerMembers(server.id); saveState(); renderMembers(); openInviteModal(); showToast(`${friend.name} added to ${server.name}`); })
        .catch(error => showToast(error.message));
    }
    return;
  }
  const dmCall = event.target.closest('[data-call-friend]');
  if (dmCall) { openCallModal(dmCall.dataset.callFriend); return; }
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') { closeSidebar(); $('#channelContextMenu').hidden = true; if ($('#appModal').open) closeModal(); if ($('#authDialog').open) $('#authDialog').close(); }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !$('#appShell').hidden) { event.preventDefault(); openModal('Jump to a channel', `<form class="modal-form" id="jumpForm"><label>Search servers and channels<input name="query" id="jumpQuery" placeholder="Type a channel name…" autofocus></label><div class="modal-action-list">${getChannels().map(channel => `<button type="button" data-channel="${escapeHtml(channel.id)}">${channel.categoryType === 'voice' ? '◖' : '#'} ${escapeHtml(channel.name)} <span>↵</span></button>`).join('')}</div></form>`); }
});

$('#userMenu').addEventListener('click', openProfileMenu);

async function bootSidequest() {
  $('#emailScreen').hidden = false; $('#appShell').hidden = true;
  if (location.protocol === 'file:') {
    state = clone(defaultState); state.authenticated = false; state.profile = null; renderAuth();
    setSignInEnabled(false);
    setAuthStatus('This preview needs to be published before people can sign in.', false);
    showLaunchNotice('Publish Sidequest to the web', 'Upload this site to a static host and open its public HTTPS address. A browser file cannot provide hosted email sign-in.');
    return;
  }
  if (!cloudClient) {
    state = clone(defaultState); state.authenticated = false; state.profile = null; renderAuth();
    setSignInEnabled(false);
    setAuthStatus('Hosted sign-in needs a Supabase project.', false);
    showLaunchNotice('Connect Sidequest to Supabase', cloudConfigError || 'Add your Supabase project URL and publishable key to config.js, then publish the site. The setup guide walks through hosted login and database setup.');
    return;
  }
  try {
    setSignInEnabled(true);
    const { data, error } = await cloudClient.auth.getSession();
    if (error) throw error;
    if (data.session?.user) await activateUser(data.session.user);
    else { state = clone(defaultState); state.authenticated = false; state.profile = null; renderAuth(); }
  } catch (error) {
    state = clone(defaultState); state.authenticated = false; state.profile = null; renderAuth();
    setAuthStatus(error.message || 'Sidequest could not connect to its hosted sign-in service.', true);
    showLaunchNotice('Check the hosted setup', 'Confirm the project URL and publishable key in config.js, and run the included database setup SQL in your Supabase project.');
  }
}
bootSidequest();


