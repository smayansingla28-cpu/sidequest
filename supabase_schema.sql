-- Run this once in Supabase Dashboard > SQL Editor.
-- The browser app uses only the publishable key. Row Level Security keeps each
-- account's saved state private and limits friend/profile access to signed-in users.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null check (username ~ '^[A-Za-z0-9_.]{3,20}$'),
  display_name text not null check (char_length(display_name) between 1 and 32),
  bio text not null default '' check (char_length(bio) <= 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists profiles_username_lower_unique
  on public.profiles (lower(username));

create or replace function public.is_username_available(candidate_username text)
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select candidate_username ~ '^[A-Za-z0-9_.]{3,20}$'
    and not exists (select 1 from public.profiles p where lower(p.username) = lower(candidate_username));
$$;

revoke all on function public.is_username_available(text) from public;
grant execute on function public.is_username_available(text) to anon, authenticated;

create table if not exists public.account_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.friendships (
  user_a uuid not null references public.profiles(id) on delete cascade,
  user_b uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_a, user_b),
  check (user_a < user_b)
);

create table if not exists public.direct_messages (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.profiles(id) on delete cascade,
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  content text not null check (char_length(content) between 1 and 4000),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  check (sender_id <> recipient_id)
);

alter table public.direct_messages add column if not exists payload jsonb not null default '{}'::jsonb;

create index if not exists direct_messages_conversation_time
  on public.direct_messages (sender_id, recipient_id, created_at desc);
create index if not exists direct_messages_recipient_time
  on public.direct_messages (recipient_id, created_at desc);

create table if not exists public.gaming_parties (
  id uuid primary key default gen_random_uuid(),
  host_id uuid not null references public.profiles(id) on delete cascade,
  game text not null check (char_length(game) between 1 and 32),
  title text not null check (char_length(title) between 1 and 50),
  description text not null default '' check (char_length(description) <= 140),
  slots integer not null default 1 check (slots between 0 and 8),
  capacity integer not null default 1 check (capacity between 1 and 8),
  created_at timestamptz not null default now()
);

alter table public.gaming_parties add column if not exists capacity integer not null default 1;

create table if not exists public.gaming_party_members (
  party_id uuid not null references public.gaming_parties(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (party_id, user_id)
);

create index if not exists gaming_parties_open_recent
  on public.gaming_parties (created_at desc) where slots > 0;

create or replace function public.join_gaming_party(target_party_id uuid)
returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  party_host uuid;
  spots integer;
begin
  if auth.uid() is null then raise exception 'Sign in before joining a party.'; end if;
  select host_id, slots into party_host, spots
  from public.gaming_parties where id = target_party_id for update;
  if not found then raise exception 'That party is no longer available.'; end if;
  if party_host = auth.uid() then raise exception 'You are hosting this party.'; end if;
  if exists (select 1 from public.gaming_party_members where party_id = target_party_id and user_id = auth.uid()) then
    return true;
  end if;
  if spots < 1 then raise exception 'This party is full.'; end if;
  insert into public.gaming_party_members(party_id, user_id) values (target_party_id, auth.uid());
  update public.gaming_parties set slots = slots - 1 where id = target_party_id;
  return true;
end;
$$;

create or replace function public.leave_gaming_party(target_party_id uuid)
returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  party_host uuid;
begin
  if auth.uid() is null then raise exception 'Sign in before changing a party roster.'; end if;
  select host_id into party_host from public.gaming_parties where id = target_party_id for update;
  if not found then raise exception 'That party is no longer available.'; end if;
  if party_host = auth.uid() then raise exception 'Hosts manage their own party from the party board.'; end if;
  delete from public.gaming_party_members where party_id = target_party_id and user_id = auth.uid();
  if found then
    update public.gaming_parties set slots = least(capacity, slots + 1) where id = target_party_id;
  end if;
  return true;
end;
$$;

create table if not exists public.server_data (
  id text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  data jsonb not null,
  is_public boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.server_members (
  server_id text not null references public.server_data(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'Member' check (role in ('Owner', 'Admin', 'Moderator', 'Member')),
  created_at timestamptz not null default now(),
  primary key (server_id, user_id)
);

create table if not exists public.community_listings (
  server_id text primary key references public.server_data(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  short text not null default '',
  game text not null default '',
  description text not null default '',
  member_count integer not null default 1 check (member_count >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.server_messages (
  id uuid primary key default gen_random_uuid(),
  server_id text not null references public.server_data(id) on delete cascade,
  channel_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  username text not null,
  display_name text not null,
  content text not null check (char_length(content) between 1 and 4000),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists server_messages_channel_time
  on public.server_messages (server_id, channel_id, created_at desc);

create table if not exists public.server_forum_posts (
  id uuid primary key default gen_random_uuid(),
  server_id text not null references public.server_data(id) on delete cascade,
  channel_id text not null,
  author_id uuid not null references public.profiles(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 70),
  body text not null default '' check (char_length(body) <= 600),
  created_at timestamptz not null default now()
);

create table if not exists public.server_forum_replies (
  id uuid primary key default gen_random_uuid(),
  server_id text not null references public.server_data(id) on delete cascade,
  post_id uuid not null references public.server_forum_posts(id) on delete cascade,
  author_id uuid not null references public.profiles(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now()
);

create table if not exists public.server_events (
  id uuid primary key default gen_random_uuid(),
  server_id text not null references public.server_data(id) on delete cascade,
  channel_id text not null,
  author_id uuid not null references public.profiles(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 60),
  game text not null default '' check (char_length(game) <= 36),
  starts_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists public.server_event_rsvps (
  server_id text not null references public.server_data(id) on delete cascade,
  event_id uuid not null references public.server_events(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (event_id, user_id)
);

create index if not exists server_forum_posts_channel_recent on public.server_forum_posts (server_id, channel_id, created_at desc);
create index if not exists server_forum_replies_post_recent on public.server_forum_replies (post_id, created_at asc);
create index if not exists server_events_channel_time on public.server_events (server_id, channel_id, starts_at asc);

create or replace function public.is_server_member(target_server_id text)
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.server_members sm
    where sm.server_id = target_server_id and sm.user_id = auth.uid()
  );
$$;

create or replace function public.has_server_role(target_server_id text, allowed_roles text[])
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.server_members sm
    where sm.server_id = target_server_id and sm.user_id = auth.uid() and sm.role = any(allowed_roles)
  );
$$;

create or replace function public.join_public_server(target_server_id text)
returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in before joining a server.';
  end if;
  if not exists (
    select 1 from public.community_listings c
    join public.server_data s on s.id = c.server_id
    where c.server_id = target_server_id and s.is_public
  ) then
    raise exception 'That community is not available.';
  end if;
  insert into public.server_members(server_id, user_id, role)
  values (target_server_id, auth.uid(), 'Member')
  on conflict (server_id, user_id) do nothing;
  return true;
end;
$$;

create or replace function public.invite_server_member(target_server_id text, target_user_id uuid)
returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or not public.has_server_role(target_server_id, array['Owner', 'Admin', 'Moderator']) then
    raise exception 'You do not have permission to invite members.';
  end if;
  insert into public.server_members(server_id, user_id, role)
  values (target_server_id, target_user_id, 'Member')
  on conflict (server_id, user_id) do nothing;
  return true;
end;
$$;

create or replace function public.transfer_server_owner(target_server_id text, target_user_id uuid)
returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or not public.has_server_role(target_server_id, array['Owner']) then
    raise exception 'Only the current owner can transfer ownership.';
  end if;
  if not exists (
    select 1 from public.server_members sm
    where sm.server_id = target_server_id and sm.user_id = target_user_id
  ) then
    raise exception 'The new owner must already be a server member.';
  end if;
  if target_user_id = auth.uid() then return true; end if;

  update public.server_data
  set owner_id = target_user_id, updated_at = now()
  where id = target_server_id;
  update public.community_listings
  set owner_id = target_user_id, updated_at = now()
  where server_id = target_server_id;
  update public.server_members
  set role = 'Owner'
  where server_id = target_server_id and user_id = target_user_id;
  update public.server_members
  set role = 'Admin'
  where server_id = target_server_id and user_id = auth.uid();
  return true;
end;
$$;

create or replace function public.protect_server_data_owner()
returns trigger
language plpgsql set search_path = public, pg_temp
as $$
begin
  if (new.owner_id is distinct from old.owner_id or new.is_public is distinct from old.is_public)
     and not public.has_server_role(old.id, array['Owner']) then
    raise exception 'Only the server owner can change ownership or community visibility.';
  end if;
  return new;
end;
$$;

drop trigger if exists server_data_protect_owner on public.server_data;
create trigger server_data_protect_owner before update on public.server_data
for each row execute function public.protect_server_data_owner();

create or replace function public.protect_server_owner_role()
returns trigger
language plpgsql set search_path = public, pg_temp
as $$
begin
  if new.server_id <> old.server_id or new.user_id <> old.user_id then
    raise exception 'A server membership cannot be moved to a different server or account.';
  end if;
  if old.role = 'Owner' and not public.has_server_role(old.server_id, array['Owner']) then
    raise exception 'Only the owner can change the owner role.';
  end if;
  if new.role = 'Owner' and not public.has_server_role(new.server_id, array['Owner']) then
    raise exception 'Only the owner can assign ownership.';
  end if;
  return new;
end;
$$;

drop trigger if exists server_members_protect_owner on public.server_members;
create trigger server_members_protect_owner before update on public.server_members
for each row execute function public.protect_server_owner_role();

create or replace function public.refresh_community_member_count()
returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  target_id text := coalesce(new.server_id, old.server_id);
begin
  update public.community_listings c
  set member_count = (select count(*)::integer from public.server_members sm where sm.server_id = target_id),
      updated_at = now()
  where c.server_id = target_id;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop trigger if exists server_members_refresh_count on public.server_members;
create trigger server_members_refresh_count after insert or delete on public.server_members
for each row execute function public.refresh_community_member_count();

create or replace function public.set_server_message_author()
returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  new.user_id := auth.uid();
  select p.username, p.display_name into new.username, new.display_name
  from public.profiles p where p.id = auth.uid();
  return new;
end;
$$;

drop trigger if exists server_message_author on public.server_messages;
create trigger server_message_author before insert on public.server_messages
for each row execute function public.set_server_message_author();

alter table public.profiles enable row level security;
alter table public.account_state enable row level security;
alter table public.friendships enable row level security;
alter table public.direct_messages enable row level security;
alter table public.gaming_parties enable row level security;
alter table public.gaming_party_members enable row level security;
alter table public.server_data enable row level security;
alter table public.server_members enable row level security;
alter table public.community_listings enable row level security;
alter table public.server_messages enable row level security;
alter table public.server_forum_posts enable row level security;
alter table public.server_forum_replies enable row level security;
alter table public.server_events enable row level security;
alter table public.server_event_rsvps enable row level security;

drop policy if exists "Signed-in users can find profiles" on public.profiles;
create policy "Signed-in users can find profiles"
  on public.profiles for select to authenticated using (true);
drop policy if exists "Users can create their own profile" on public.profiles;
create policy "Users can create their own profile"
  on public.profiles for insert to authenticated with check (auth.uid() = id);
drop policy if exists "Users can update their own profile" on public.profiles;
create policy "Users can update their own profile"
  on public.profiles for update to authenticated using (auth.uid() = id) with check (auth.uid() = id);

drop policy if exists "Users can read their own account state" on public.account_state;
create policy "Users can read their own account state"
  on public.account_state for select to authenticated using (auth.uid() = user_id);
drop policy if exists "Users can create their own account state" on public.account_state;
create policy "Users can create their own account state"
  on public.account_state for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "Users can update their own account state" on public.account_state;
create policy "Users can update their own account state"
  on public.account_state for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "Friends can see their friendship links" on public.friendships;
create policy "Friends can see their friendship links"
  on public.friendships for select to authenticated using (auth.uid() = user_a or auth.uid() = user_b);
drop policy if exists "Signed-in users can add a friendship" on public.friendships;
create policy "Signed-in users can add a friendship"
  on public.friendships for insert to authenticated with check ((auth.uid() = user_a or auth.uid() = user_b) and user_a < user_b);
drop policy if exists "Either friend can remove a friendship" on public.friendships;
create policy "Either friend can remove a friendship"
  on public.friendships for delete to authenticated using (auth.uid() = user_a or auth.uid() = user_b);

drop policy if exists "Friends can read direct messages" on public.direct_messages;
create policy "Friends can read direct messages"
  on public.direct_messages for select to authenticated
  using (
    (sender_id = auth.uid() or recipient_id = auth.uid())
    and exists (
      select 1 from public.friendships f
      where f.user_a = least(sender_id, recipient_id)
        and f.user_b = greatest(sender_id, recipient_id)
    )
  );
drop policy if exists "Friends can send direct messages" on public.direct_messages;
create policy "Friends can send direct messages"
  on public.direct_messages for insert to authenticated
  with check (
    sender_id = auth.uid()
    and exists (
      select 1 from public.friendships f
      where f.user_a = least(sender_id, recipient_id)
        and f.user_b = greatest(sender_id, recipient_id)
    )
  );

drop policy if exists "Signed-in users can discover gaming parties" on public.gaming_parties;
create policy "Signed-in users can discover gaming parties"
  on public.gaming_parties for select to authenticated using (true);
drop policy if exists "Users can host their own gaming parties" on public.gaming_parties;
create policy "Users can host their own gaming parties"
  on public.gaming_parties for insert to authenticated with check (host_id = auth.uid());
drop policy if exists "Hosts can close their gaming parties" on public.gaming_parties;
create policy "Hosts can close their gaming parties"
  on public.gaming_parties for delete to authenticated using (host_id = auth.uid());

drop policy if exists "Signed-in users can view party rosters" on public.gaming_party_members;
create policy "Signed-in users can view party rosters"
  on public.gaming_party_members for select to authenticated using (true);

drop policy if exists "Server members can read their server" on public.server_data;
create policy "Server members can read their server"
  on public.server_data for select to authenticated using (owner_id = auth.uid() or public.is_server_member(id));
drop policy if exists "Users can create their own server" on public.server_data;
create policy "Users can create their own server"
  on public.server_data for insert to authenticated with check (owner_id = auth.uid());
drop policy if exists "Server managers can update server content" on public.server_data;
create policy "Server managers can update server content"
  on public.server_data for update to authenticated
  using (owner_id = auth.uid() or public.has_server_role(id, array['Admin', 'Moderator']))
  with check (owner_id = auth.uid() or public.has_server_role(id, array['Admin', 'Moderator']));
drop policy if exists "Only owners can delete a server" on public.server_data;
create policy "Only owners can delete a server"
  on public.server_data for delete to authenticated using (owner_id = auth.uid());

drop policy if exists "Server members can view member lists" on public.server_members;
create policy "Server members can view member lists"
  on public.server_members for select to authenticated using (public.is_server_member(server_id));
drop policy if exists "Owners can add the owner row" on public.server_members;
create policy "Owners can add the owner row"
  on public.server_members for insert to authenticated
  with check (user_id = auth.uid() and role = 'Owner' and exists (
    select 1 from public.server_data s where s.id = server_id and s.owner_id = auth.uid()
  ));
drop policy if exists "Owners and admins can update member roles" on public.server_members;
create policy "Owners and admins can update member roles"
  on public.server_members for update to authenticated
  using (public.has_server_role(server_id, array['Owner', 'Admin']))
  with check (
    public.has_server_role(server_id, array['Owner', 'Admin'])
    and (role <> 'Owner' or public.has_server_role(server_id, array['Owner']))
  );
drop policy if exists "Owners and admins can remove members" on public.server_members;
create policy "Owners and admins can remove members"
  on public.server_members for delete to authenticated
  using (
    (public.has_server_role(server_id, array['Owner', 'Admin']) and role <> 'Owner')
    or (user_id = auth.uid() and role <> 'Owner')
  );

drop policy if exists "Anyone can discover public servers" on public.community_listings;
create policy "Anyone can discover public servers"
  on public.community_listings for select using (true);
drop policy if exists "Owners can publish their servers" on public.community_listings;
create policy "Owners can publish their servers"
  on public.community_listings for insert to authenticated
  with check (owner_id = auth.uid() and exists (
    select 1 from public.server_data s where s.id = server_id and s.owner_id = auth.uid()
  ));
drop policy if exists "Owners can update their server listings" on public.community_listings;
create policy "Owners can update their server listings"
  on public.community_listings for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists "Owners can remove their server listings" on public.community_listings;
create policy "Owners can remove their server listings"
  on public.community_listings for delete to authenticated using (owner_id = auth.uid());

drop policy if exists "Members can read server messages" on public.server_messages;
create policy "Members can read server messages"
  on public.server_messages for select to authenticated using (public.is_server_member(server_id));
drop policy if exists "Members can send server messages" on public.server_messages;
create policy "Members can send server messages"
  on public.server_messages for insert to authenticated with check (public.is_server_member(server_id) and user_id = auth.uid());
drop policy if exists "Authors and moderators can delete messages" on public.server_messages;
create policy "Authors and moderators can delete messages"
  on public.server_messages for delete to authenticated using (
    user_id = auth.uid() or public.has_server_role(server_id, array['Owner', 'Admin', 'Moderator'])
  );

drop policy if exists "Server members can read forum posts" on public.server_forum_posts;
create policy "Server members can read forum posts"
  on public.server_forum_posts for select to authenticated using (public.is_server_member(server_id));
drop policy if exists "Members can create forum posts" on public.server_forum_posts;
create policy "Members can create forum posts"
  on public.server_forum_posts for insert to authenticated with check (public.is_server_member(server_id) and author_id = auth.uid());
drop policy if exists "Authors and moderators can remove forum posts" on public.server_forum_posts;
create policy "Authors and moderators can remove forum posts"
  on public.server_forum_posts for delete to authenticated using (author_id = auth.uid() or public.has_server_role(server_id, array['Owner', 'Admin', 'Moderator']));

drop policy if exists "Server members can read forum replies" on public.server_forum_replies;
create policy "Server members can read forum replies"
  on public.server_forum_replies for select to authenticated using (
    public.is_server_member(server_id) and exists (
      select 1 from public.server_forum_posts p where p.id = post_id and p.server_id = server_forum_replies.server_id
    )
  );
drop policy if exists "Members can create forum replies" on public.server_forum_replies;
create policy "Members can create forum replies"
  on public.server_forum_replies for insert to authenticated with check (
    author_id = auth.uid() and public.is_server_member(server_id) and exists (
      select 1 from public.server_forum_posts p where p.id = post_id and p.server_id = server_forum_replies.server_id
    )
  );

drop policy if exists "Server members can read events" on public.server_events;
create policy "Server members can read events"
  on public.server_events for select to authenticated using (public.is_server_member(server_id));
drop policy if exists "Members can create events" on public.server_events;
create policy "Members can create events"
  on public.server_events for insert to authenticated with check (public.is_server_member(server_id) and author_id = auth.uid());
drop policy if exists "Authors and moderators can remove events" on public.server_events;
create policy "Authors and moderators can remove events"
  on public.server_events for delete to authenticated using (author_id = auth.uid() or public.has_server_role(server_id, array['Owner', 'Admin', 'Moderator']));

drop policy if exists "Server members can read event RSVPs" on public.server_event_rsvps;
create policy "Server members can read event RSVPs"
  on public.server_event_rsvps for select to authenticated using (
    public.is_server_member(server_id) and exists (
      select 1 from public.server_events e where e.id = event_id and e.server_id = server_event_rsvps.server_id
    )
  );
drop policy if exists "Members can RSVP to events" on public.server_event_rsvps;
create policy "Members can RSVP to events"
  on public.server_event_rsvps for insert to authenticated with check (
    user_id = auth.uid() and public.is_server_member(server_id) and exists (
      select 1 from public.server_events e where e.id = event_id and e.server_id = server_event_rsvps.server_id
    )
  );
drop policy if exists "Members can update their own RSVP" on public.server_event_rsvps;
create policy "Members can update their own RSVP"
  on public.server_event_rsvps for update to authenticated
  using (user_id = auth.uid() and public.is_server_member(server_id) and exists (
    select 1 from public.server_events e where e.id = event_id and e.server_id = server_event_rsvps.server_id
  ))
  with check (user_id = auth.uid() and public.is_server_member(server_id) and exists (
    select 1 from public.server_events e where e.id = event_id and e.server_id = server_event_rsvps.server_id
  ));
drop policy if exists "Members can remove their own RSVP" on public.server_event_rsvps;
create policy "Members can remove their own RSVP"
  on public.server_event_rsvps for delete to authenticated using (user_id = auth.uid() and public.is_server_member(server_id));

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.server_data to authenticated;
grant select, insert, update, delete on public.server_members to authenticated;
grant select, insert, update, delete on public.community_listings to anon, authenticated;
grant select, insert, delete on public.server_messages to authenticated;
grant select, insert, delete on public.server_forum_posts to authenticated;
grant select, insert on public.server_forum_replies to authenticated;
grant select, insert, delete on public.server_events to authenticated;
grant select, insert, update, delete on public.server_event_rsvps to authenticated;
grant execute on function public.is_server_member(text) to authenticated;
grant execute on function public.has_server_role(text, text[]) to authenticated;
grant execute on function public.join_public_server(text) to authenticated;
grant execute on function public.invite_server_member(text, uuid) to authenticated;
grant execute on function public.transfer_server_owner(text, uuid) to authenticated;
grant execute on function public.join_gaming_party(uuid) to authenticated;
grant execute on function public.leave_gaming_party(uuid) to authenticated;

grant select, insert, update on public.profiles to authenticated;
grant select, insert, update on public.account_state to authenticated;
grant select, insert, delete on public.friendships to authenticated;
grant select, insert on public.direct_messages to authenticated;
grant select, insert, delete on public.gaming_parties to authenticated;
grant select on public.gaming_party_members to authenticated;

-- Keep chat, forum, event, and party updates live across signed-in sessions.
-- If the publication is unavailable, add these tables in Database > Replication.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'server_messages'
    ) then alter publication supabase_realtime add table public.server_messages; end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'direct_messages'
    ) then alter publication supabase_realtime add table public.direct_messages; end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'gaming_parties'
    ) then alter publication supabase_realtime add table public.gaming_parties; end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'gaming_party_members'
    ) then alter publication supabase_realtime add table public.gaming_party_members; end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'server_forum_posts'
    ) then alter publication supabase_realtime add table public.server_forum_posts; end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'server_forum_replies'
    ) then alter publication supabase_realtime add table public.server_forum_replies; end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'server_events'
    ) then alter publication supabase_realtime add table public.server_events; end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'server_event_rsvps'
    ) then alter publication supabase_realtime add table public.server_event_rsvps; end if;
  end if;
end;
$$;
