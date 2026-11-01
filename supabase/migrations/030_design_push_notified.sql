-- Tracks whether a "new design" push has been sent for a design.
-- NULL = never announced. The notify-new-design Edge Function claims a row
-- atomically (set where null) so a design is announced at most once.

alter table public.designs
  add column if not exists push_notified_at timestamptz;

-- Already-live designs predate push notifications; never announce them as "new".
-- Existing drafts stay NULL so they are announced when first published.
update public.designs
set push_notified_at = now()
where push_notified_at is null
  and is_active = true;
