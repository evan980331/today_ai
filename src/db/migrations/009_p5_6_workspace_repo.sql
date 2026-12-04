-- P5.6 Coding Worker workspace: remember WHERE inside the workspace root the
-- attached/cloned Git repository lives. Additive only; existing rows keep NULL
-- and keep resolving their workspace root exactly as before.
ALTER TABLE workspaces ADD COLUMN git_subdir TEXT;
