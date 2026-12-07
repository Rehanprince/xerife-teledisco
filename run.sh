#!/bin/bash
# Script para rodar o Xerife TeleDisco no macOS/Linux
# Uso: ./run.sh

set -e

echo "=== Xerife TeleDisco - Modo Desenvolvimento (macOS/Linux) ==="

# Verifica se Node.js está instalado
if ! command -v node &> /dev/null; then
    echo "ERRO: Node.js não encontrado. Instale Node.js 20+ em https://nodejs.org/"
    exit 1
fi

NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 20 ]; then
    echo "ERRO: Node.js 20+ necessário. Versão atual: $(node -v)"
    exit 1
fi

# Verifica se está no diretório correto
if [ ! -f "package.json" ]; then
    echo "ERRO: Execute este script no diretório raiz do projeto"
    exit 1
fi

# Verifica macFUSE no macOS
if [[ "$OSTYPE" == "darwin"* ]]; then
    if ! pkgutil --pkg-info=io.macfuse.installer.components.core &> /dev/null; then
        echo "AVISO: macFUSE não encontrado."
        echo "Instale com: brew install macfuse"
        echo "Ou baixe em: https://osxfuse.github.io/"
        echo ""
        read -p "Continuar mesmo assim? (s/N) " -n 1 -r
        echo
        if [[ ! $REPLY =~ ^[Ss]$ ]]; then
            exit 1
        fi
    fi
fi

# Instala dependências se necessário
if [ ! -d "node_modules" ]; then
    echo "Instalando dependências..."
    npm install
fi

# Verifica rclone
if [[ "$OSTYPE" == "darwin"* ]]; then
    RCLONE_PATH="./vendor/rclone"
else
    RCLONE_PATH="./vendor/rclone"
fi

if [ ! -f "$RCLONE_PATH" ]; then
    echo "AVISO: rclone não encontrado em $RCLONE_PATH"
    echo "Baixe o rclone para sua plataforma em https://rclone.org/downloads/"
    echo "E coloque na pasta vendor/"
fi

# Verifica chave da API do Telegram
if [ ! -f "src/chave-api.dat" ]; then
    echo "AVISO: Chave da API do Telegram não configurada."
    echo "Registre seu app em https://my.telegram.org (API development tools)"
    echo "Depois execute: node build/definir-chave.js <api_id> <api_hash>"
    echo ""
fi

echo "Iniciando Xerife TeleDisco..."
npm start