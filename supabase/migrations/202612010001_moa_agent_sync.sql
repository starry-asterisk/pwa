-- Authorize one Windows installation to sync its local MCP edits.
begin;

create table moa_private.agent_devices (
  owner_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null,
  token_hash bytea not null unique,
  primary key (owner_id, device_id)
);

create table moa_private.agent_edit_notices (
  owner_id uuid not null references auth.users(id) on delete cascade,
  note_id uuid not null,
  version uuid not null,
  origin_device_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  claimed_at timestamptz,
  primary key (owner_id, note_id, version)
);

alter table moa_private.agent_devices enable row level security;
alter table moa_private.agent_edit_notices enable row level security;
revoke all on moa_private.agent_devices, moa_private.agent_edit_notices from public, anon, authenticated, service_role;

create function public.create_moa_agent_token(p_device_id uuid)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  current_owner uuid := auth.uid();
  token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  if current_owner is null or p_device_id is null then
    raise exception 'Authentication and a device ID are required' using errcode = '28000';
  end if;
  insert into moa_private.agent_devices (owner_id, device_id, token_hash)
    values (current_owner, p_device_id, sha256(convert_to(token, 'UTF8')))
    on conflict (owner_id, device_id) do update set token_hash = excluded.token_hash;
  return token;
end;
$$;

create function public.revoke_moa_agent_token(p_device_id uuid)
returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  delete from moa_private.agent_devices where owner_id = auth.uid() and device_id = p_device_id;
  return found;
end;
$$;

create function moa_private.check_agent_token(p_token text)
returns moa_private.agent_devices
language plpgsql set search_path = ''
as $$
declare
  device moa_private.agent_devices;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid device credential' using errcode = '28000';
  end if;
  select * into device from moa_private.agent_devices
    where token_hash = sha256(convert_to(p_token, 'UTF8')) for share;
  if not found then
    raise exception 'Invalid device credential' using errcode = '28000';
  end if;
  return device;
end;
$$;

-- The existing note write rules are shared; only the two entry points can supply an owner.
create function moa_private.save_note_for_owner(
  current_owner uuid,
  p_id uuid,
  p_data jsonb,
  p_version uuid,
  p_expected_version uuid,
  p_origin_device_id uuid
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  stored public.notes%rowtype;
  attachment_paths text[];
  retired_paths text[];
begin
  if current_owner is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if p_id is null or p_version is null or p_origin_device_id is null
    or not public.is_valid_note_data(p_data) then
    raise exception 'Invalid note data' using errcode = '22023';
  end if;

  perform moa_private.lock_note_owner(current_owner);
  select array_agg(distinct object_name) into attachment_paths
  from moa_private.note_attachment_paths(current_owner, p_data);

  if exists (select 1 from public.note_tombstones where owner_id = current_owner and id = p_id) then
    -- Older clients may have uploaded an attachment before attempting to
    -- sync this deleted note. Retire such paths only if no note uses them.
    perform moa_private.retire_note_attachments(current_owner, attachment_paths, true);
    return jsonb_build_object('status', 'purged');
  end if;

  select * into stored from public.notes
    where owner_id = current_owner and id = p_id for update;

  if stored.id is not null then
    if stored.version = p_version then
      if stored.data = p_data and stored.origin_device_id = p_origin_device_id then
        return jsonb_build_object('status', 'saved', 'note', to_jsonb(stored));
      end if;
      raise exception 'A version cannot be reused for different content' using errcode = '22023';
    end if;
    if p_expected_version is distinct from stored.version then
      return jsonb_build_object('status', 'conflict', 'note', to_jsonb(stored));
    end if;
  elsif p_expected_version is not null then
    raise exception 'Remote note missing; verify your sync configuration' using errcode = '40001';
  end if;

  select array_agg(object_name order by object_name) into retired_paths
  from public.note_attachment_gc
  where owner_id = current_owner and object_name = any(attachment_paths);
  if retired_paths is not null then
    return jsonb_build_object('status', 'attachment_purged', 'object_names', to_jsonb(retired_paths));
  end if;

  if stored.id is not null then
    update public.notes set
      data = p_data,
      version = p_version,
      origin_device_id = p_origin_device_id,
      updated_at = clock_timestamp()
    where owner_id = current_owner and id = p_id
    returning * into stored;
  else
    insert into public.notes (owner_id, id, data, version, origin_device_id)
      values (current_owner, p_id, p_data, p_version, p_origin_device_id)
      returning * into stored;
  end if;
  return jsonb_build_object('status', 'saved', 'note', to_jsonb(stored));
end;
$$;

create or replace function public.save_note(
  p_id uuid, p_data jsonb, p_version uuid, p_expected_version uuid, p_origin_device_id uuid
)
returns jsonb
language sql security definer set search_path = ''
as $$
  select moa_private.save_note_for_owner(auth.uid(), p_id, p_data, p_version, p_expected_version, p_origin_device_id);
$$;

create function public.save_moa_agent_note(
  p_token text, p_id uuid, p_data jsonb, p_version uuid, p_expected_version uuid, p_operation text
)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  device moa_private.agent_devices := moa_private.check_agent_token(p_token);
  previous public.notes;
  result jsonb;
begin
  if p_operation is null or p_operation not in ('create', 'update', 'trash')
     or p_id is null or p_version is null or not public.is_valid_note_data(p_data) then
    raise exception 'Invalid agent note' using errcode = '22023';
  end if;
  perform moa_private.lock_note_owner(device.owner_id);
  select * into previous from public.notes where owner_id = device.owner_id and id = p_id;

  -- A retry after this revision was superseded can still drain its existing notice.
  if exists (
    select 1 from moa_private.agent_edit_notices
    where owner_id = device.owner_id and note_id = p_id and version = p_version
      and origin_device_id = device.device_id
  ) then
    if previous.version = p_version then
      return jsonb_build_object('status', 'saved', 'note', to_jsonb(previous), 'notify', true);
    end if;
    return jsonb_build_object('status', 'superseded', 'note', to_jsonb(previous), 'notify', true);
  end if;

  if previous.id is not null and previous.version <> p_version
     and p_expected_version is distinct from previous.version then
    return jsonb_build_object('status', 'conflict', 'note', to_jsonb(previous));
  end if;
  if previous.id is null then
    if exists (select 1 from public.note_tombstones where owner_id = device.owner_id and id = p_id) then
      return moa_private.save_note_for_owner(device.owner_id, p_id, p_data, p_version, p_expected_version, device.device_id);
    end if;
    if p_expected_version is not null then
      return jsonb_build_object('status', 'missing');
    end if;
  end if;
  if previous.data->>'deletedAt' is not null and p_data->>'deletedAt' is null then
    return jsonb_build_object('status', 'conflict', 'note', to_jsonb(previous));
  end if;

  -- New or changed metadata only syncs after the browser has uploaded the original files.
  if (previous.data->'attachments') is distinct from (p_data->'attachments')
     and exists (
       select 1 from moa_private.note_attachment_paths(device.owner_id, p_data) as path
       where not exists (
         select 1 from storage.objects as object
         where object.bucket_id = 'note-images' and object.name = path.object_name
       )
     ) then
    return jsonb_build_object('status', 'attachments_pending');
  end if;
  result := moa_private.save_note_for_owner(
    device.owner_id, p_id, p_data, p_version, p_expected_version, device.device_id
  );

  if result->>'status' = 'saved' and previous.id is not null and previous.version <> p_version
     and p_operation = 'update' and p_data->>'deletedAt' is null
     and (previous.data->'title', previous.data->'body', previous.data->'tags')
        is distinct from (p_data->'title', p_data->'body', p_data->'tags') then
    insert into moa_private.agent_edit_notices (owner_id, note_id, version, origin_device_id)
      values (device.owner_id, p_id, p_version, device.device_id) on conflict do nothing;
    result := result || '{"notify":true}'::jsonb;
  end if;
  return result;
end;
$$;

-- Only the push function can claim a notice, and only with its originating device token.
create function public.claim_moa_agent_edit_notice(p_token text, p_note_id uuid, p_version uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  device moa_private.agent_devices := moa_private.check_agent_token(p_token);
  claimed moa_private.agent_edit_notices;
begin
  update moa_private.agent_edit_notices
  set claimed_at = clock_timestamp()
  where owner_id = device.owner_id and note_id = p_note_id and version = p_version
    and origin_device_id = device.device_id and claimed_at is null
  returning * into claimed;
  if not found then return null; end if;
  return jsonb_build_object(
    'id', claimed.note_id, 'owner_id', claimed.owner_id,
    'version', claimed.version, 'origin_device_id', claimed.origin_device_id
  );
end;
$$;

revoke all on function moa_private.check_agent_token(text) from public, anon, authenticated;
revoke all on function moa_private.save_note_for_owner(uuid, uuid, jsonb, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.create_moa_agent_token(uuid) from public, anon, authenticated;
revoke all on function public.revoke_moa_agent_token(uuid) from public, anon, authenticated;
revoke all on function public.save_moa_agent_note(text, uuid, jsonb, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.claim_moa_agent_edit_notice(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.create_moa_agent_token(uuid) to authenticated;
grant execute on function public.revoke_moa_agent_token(uuid) to authenticated;
grant execute on function public.save_moa_agent_note(text, uuid, jsonb, uuid, uuid, text) to anon, authenticated;
grant execute on function public.claim_moa_agent_edit_notice(text, uuid, uuid) to service_role;

notify pgrst, 'reload schema';
commit;
