-- The number of each project's last ticket (ADR 0057), which 0039 numbers tickets from.
--
-- Expand-only: a nullable column that the previous release neither reads nor writes. It is a file of
-- its own so that no migration ever locks projects and tickets together: whoever creates a ticket
-- locks both too, and the two could wait for each other.
ALTER TABLE projects
  -- Null until the project's first ticket after 0039, which then counts on from the highest number.
  ADD COLUMN last_ticket_number integer CHECK (last_ticket_number >= 1);
