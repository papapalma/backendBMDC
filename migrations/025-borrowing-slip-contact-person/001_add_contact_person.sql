-- Migration 025: Add dedicated optional Contact Person fields to borrowing_slips and lendings
-- Addresses panelist recommendation (Sheryl #7): explicit Contact Person on Borrowing Slip.

ALTER TABLE public.borrowing_slips
  ADD COLUMN IF NOT EXISTS contact_person VARCHAR(255),
  ADD COLUMN IF NOT EXISTS contact_person_number VARCHAR(100);

ALTER TABLE public.lendings
  ADD COLUMN IF NOT EXISTS contact_person VARCHAR(255),
  ADD COLUMN IF NOT EXISTS contact_person_number VARCHAR(100);

COMMENT ON COLUMN public.borrowing_slips.contact_person IS 'Optional dedicated contact person name for equipment borrowing slip';
COMMENT ON COLUMN public.borrowing_slips.contact_person_number IS 'Optional dedicated contact person phone/contact number for borrowing slip';
COMMENT ON COLUMN public.lendings.contact_person IS 'Optional dedicated contact person name for equipment lending';
COMMENT ON COLUMN public.lendings.contact_person_number IS 'Optional dedicated contact person phone/contact number for equipment lending';
