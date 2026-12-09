@echo off
title PaperVault - Servidor Local
echo Iniciando PaperVault no seu navegador...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1"