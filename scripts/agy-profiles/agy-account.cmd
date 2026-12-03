@echo off
rem Antigravity with one account, named after this file: copy it as agy-<account>.cmd
rem (for example agy-work.cmd) next to agy-profile.ps1, and add <account> to
rem antigravityAccounts in <app-home>\workbench.json.
set "name=%~n0"
set "name=%name:agy-=%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\agy\bin\agy-profile.ps1" %name% %*
