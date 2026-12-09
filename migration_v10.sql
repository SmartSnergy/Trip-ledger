-- Trip Ledger v10 — run after v9
-- Fixes: M2 (settlement data constraints to prevent rigging)

-- ── 1. claimed_amount must be non-negative and not exceed the item price ───────
alter table public.line_items
  drop constraint if exists line_items_claimed_amount_chk;
alter table public.line_items
  add constraint line_items_claimed_amount_chk
    check (claimed_amount is null or (claimed_amount >= 0 and claimed_amount <= abs(price)));

-- ── 2. Receipt total must be non-negative ────────────────────────────────────
alter table public.receipts
  drop constraint if exists receipts_total_chk;
alter table public.receipts
  add constraint receipts_total_chk check (total >= 0);

-- ── 3. Payer amounts validated via trigger (payers is jsonb) ─────────────────
-- Prevents negative credit and amounts that don't sum to the receipt total.
create or replace function public.validate_receipt_payers()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_payer jsonb;
  v_sum   numeric := 0;
begin
  if new.payers is null or jsonb_array_length(new.payers) = 0 then
    return new;
  end if;
  for v_payer in select * from jsonb_array_elements(new.payers)
  loop
    if (v_payer->>'amount')::numeric < 0 then
      raise exception 'Payer amount cannot be negative';
    end if;
    v_sum := v_sum + (v_payer->>'amount')::numeric;
  end loop;
  if abs(v_sum - new.total) > 0.01 then
    raise exception 'Payer amounts (%) do not sum to receipt total (%)', v_sum, new.total;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_validate_receipt_payers on public.receipts;
create trigger trg_validate_receipt_payers
  before insert or update on public.receipts
  for each row execute function public.validate_receipt_payers();
