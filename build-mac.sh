#!/bin/bash
# Script para buildar o Xerife TeleDisco para macOS
# Uso: ./build-mac.sh

set -e

echo "=== Xerife TeleDisco - Build macOS ==="

# Verifica se está no macOS
if [[ "$OSTYPE" != "darwin"* ]]; then
    echo "ERRO: Este script deve ser executado no macOS"
    exit 1
fi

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

# Verifica dependências de build
echo "Verificando dependências de build..."

# Verifica se electron-builder está disponível
if ! npx electron-builder --version &> /dev/null; then
    echo "Instalando electron-builder..."
    npm install --save-dev electron-builder
fi

# Verifica rclone para macOS
echo "Verificando rclone..."
if [ ! -f "./vendor/rclone" ]; then
    echo "rclone não encontrado em ./vendor/rclone"
    echo "Baixando rclone para macOS..."
    mkdir -p ./vendor
    ARCH=$(uname -m)
    if [ "$ARCH" = "arm64" ]; then
        RCLONE_URL="https://downloads.rclone.org/rclone-current-osx-arm64.zip"
    else
        RCLONE_URL="https://downloads.rclone.org/rclone-current-osx-amd64.zip"
    fi
    curl -L "$RCLONE_URL" -o /tmp/rclone.zip
    unzip -o /tmp/rclone.zip -d /tmp/rclone-tmp
    cp /tmp/rclone-tmp/rclone-*/rclone ./vendor/rclone
    chmod +x ./vendor/rclone
    rm -rf /tmp/rclone.zip /tmp/rclone-tmp
    echo "rclone baixado e instalado em ./vendor/rclone"
fi

# Verifica ícone .icns
if [ ! -f "./assets/icon.icns" ]; then
    echo "AVISO: Ícone .icns não encontrado em ./assets/icon.icns"
    echo "O build usará o ícone padrão do Electron."
    echo "Para criar um .icns a partir do .png:"
    echo "  1. Instale iconutil (vem com macOS)"
    echo "  2. Crie uma pasta icon.iconset com os tamanhos necessários"
    echo "  3. Rode: iconutil -c icns icon.iconset"
fi

# Verifica chave da API do Telegram
if [ ! -f "src/chave-api.dat" ]; then
    echo "AVISO: Chave da API do Telegram não configurada (src/chave-api.dat)."
    echo "O app será buildado mas não funcionará sem a chave."
    echo "Registre seu app em https://my.telegram.org (API development tools)"
    echo "Depois execute: node build/definir-chave.js <api_id> <api_hash>"
    echo ""
    read -p "Continuar mesmo assim? (s/N) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Ss]$ ]]; then
        exit 1
    fi
fi

# Limpa build anterior
echo "Limpando builds anteriores..."
rm -rf dist

# Build
echo "Iniciando build para macOS..."
npm run dist:mac

echo ""
echo "=== Build concluído! ==="
echo "Arquivos gerados em ./dist/"
ls -la dist/