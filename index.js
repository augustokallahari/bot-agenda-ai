const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const sqlite3 = require('sqlite3').verbose();
const mysql = require('mysql2/promise');
const path = require('path');
const { OpenAI } = require('openai');
const chrono = require('chrono-node');
const cron = require('node-cron');
const fs = require('fs').promises;
require('dotenv').config();

// Configurações
const DB_PATH = path.join(__dirname, 'agenda.db');
const BACKUP_PATH = path.join(__dirname, 'backups');
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = 'openai/gpt-4o-mini';
const MYSQL_HOST = '10.128.0.10';
const MYSQL_USER = process.env.MYSQL_USER || 'root';
const MYSQL_PASSWORD = process.env.MYSQL_PASSWORD || '';
const MYSQL_DATABASE = process.env.MYSQL_DATABASE || 'clientes';
const CHECKOUT_LINK = 'https://www.kallahari.com.br/cora/checkout.php';
const SUPPORT_NUMBER = '33 9818-2424';

// Sistema de contexto de conversação
const conversationContext = new Map();
const CONTEXT_TIMEOUT = 30 * 60 * 1000; // 30 minutos

// Inicializa o banco SQLite
const db = new sqlite3.Database(DB_PATH);
db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS usuarios (
        user_id TEXT PRIMARY KEY,
        subscription_status TEXT DEFAULT 'teste',
        trial_start DATETIME,
        trial_end DATETIME,
        subscription_end DATETIME,
        email TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS compromissos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        data TEXT NOT NULL,
        hora TEXT NOT NULL,
        hora_fim TEXT,
        descricao TEXT NOT NULL,
        categoria TEXT DEFAULT 'geral',
        local TEXT,
        participantes TEXT,
        recorrencia TEXT,
        notas TEXT,
        lembrete_personalizado TEXT,
        status TEXT DEFAULT 'ativo',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES usuarios(user_id)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS lembretes_enviados (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        compromisso_id INTEGER NOT NULL,
        tipo_lembrete TEXT NOT NULL,
        sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES usuarios(user_id),
        FOREIGN KEY (compromisso_id) REFERENCES compromissos(id)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS preferencias (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        chave TEXT NOT NULL,
        valor TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES usuarios(user_id),
        UNIQUE (user_id, chave)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS estatisticas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        tipo TEXT NOT NULL,
        data TEXT NOT NULL,
        valor TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES usuarios(user_id)
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_compromissos_user_data ON compromissos(user_id, data, hora)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_compromissos_status ON compromissos(user_id, status)`);
});

// Promisify SQLite functions para evitar callbacks async problemáticos
function runPromise(query, params = []) {
    return new Promise((resolve, reject) => {
        db.run(query, params, function(err) {
            if (err) return reject(err);
            resolve(this);
        });
    });
}

function allPromise(query, params = []) {
    return new Promise((resolve, reject) => {
        db.all(query, params, (err, rows) => {
            if (err) return reject(err);
            resolve(rows);
        });
    });
}

function getPromise(query, params = []) {
    return new Promise((resolve, reject) => {
        db.get(query, params, (err, row) => {
            if (err) return reject(err);
            resolve(row);
        });
    });
}

// Conexão com MySQL
async function getMySQLConnection() {
    return await mysql.createConnection({
        host: MYSQL_HOST,
        user: MYSQL_USER,
        password: MYSQL_PASSWORD,
        database: MYSQL_DATABASE
    });
}

// Cliente OpenAI para OpenRouter
const openai = new OpenAI({
    apiKey: OPENROUTER_API_KEY,
    baseURL: 'https://openrouter.ai/api/v1',
    defaultHeaders: {
        'HTTP-Referer': 'https://seu-app.com',
        'X-Title': 'Bot WhatsApp Agenda Pro'
    }
});

// Cliente WhatsApp
const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
});

// Categorias disponíveis com emojis
const CATEGORIAS = {
    trabalho: '💼',
    medico: '⚕️',
    pessoal: '👤',
    estudo: '📚',
    lazer: '🎮',
    familia: '👨‍👩‍👧‍👦',
    financeiro: '💰',
    esporte: '⚽',
    viagem: '✈️',
    geral: '📌'
};

// Função auxiliar para formatar data
function formatDate(date) {
    const day = date.getDate().toString().padStart(2, '0');
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const year = date.getFullYear();
    return `${day}/${month}/${year}`;
}

// Função para delay
async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Gera QR Code para autenticação
client.on('qr', (qr) => {
    console.log('Escaneie o QR Code com seu WhatsApp:');
    qrcode.generate(qr, { small: true });
});

client.on('ready', () => {
    console.log('Bot conectado e pronto! Versão Pro ativa.');
    scheduleReminders();
    scheduleBackup();
});

// Sistema de backup automático
async function scheduleBackup() {
    cron.schedule('0 2 * * *', async () => {
        try {
            await fs.mkdir(BACKUP_PATH, { recursive: true });
            const timestamp = new Date().toISOString().replace(/:/g, '-');
            const backupFile = path.join(BACKUP_PATH, `backup_${timestamp}.db`);
            await fs.copyFile(DB_PATH, backupFile);
            console.log(`Backup criado: ${backupFile}`);
          
            const files = await fs.readdir(BACKUP_PATH);
            const now = Date.now();
            for (const file of files) {
                const filePath = path.join(BACKUP_PATH, file);
                const stats = await fs.stat(filePath);
                if (now - stats.mtimeMs > 7 * 24 * 60 * 60 * 1000) {
                    await fs.unlink(filePath);
                }
            }
        } catch (error) {
            console.error('Erro no backup:', error);
        }
    }, { timezone: 'America/Sao_Paulo' });
}

// Carrega preferências do usuário
async function loadPreferences(userId) {
    try {
        const rows = await allPromise('SELECT chave, valor FROM preferencias WHERE user_id = ?', [userId]);
        const preferences = {};
        rows.forEach(row => {
            preferences[row.chave] = row.valor;
        });
        return preferences;
    } catch (err) {
        console.error('Erro ao carregar preferências:', err);
        throw err;
    }
}

// Função para extrair com IA
async function extrairComIA(input, context = null) {
    try {
        const systemPrompt = `Você é um assistente inteligente de agenda em português brasileiro.
        Data de referência: ${formatDate(new Date())}
      
        Extraia compromissos das mensagens e responda APENAS com JSON válido no formato:
        {
            "data": "DD/MM/AAAA",
            "hora": "HH:MM",
            "hora_fim": "HH:MM" (opcional),
            "descricao": "descrição clara",
            "categoria": "trabalho|medico|pessoal|estudo|lazer|familia|financeiro|esporte|viagem|geral",
            "local": "endereço ou local" (opcional),
            "participantes": "nomes separados por vírgula" (opcional),
            "recorrencia": "diaria|semanal|mensal|anual" (opcional),
            "lembrete_personalizado": "minutos antes" (opcional)
        }
      
        Interprete expressões como:
        - "amanhã" = próximo dia
        - "próxima segunda" = próxima segunda-feira
        - "terça" = próxima terça-feira se não especificado
        - "meio-dia" = 12:00
        - "de manhã" = 09:00 (se não especificado)
        - "à tarde" = 14:00 (se não especificado)
        - "à noite" = 19:00 (se não especificado)
        - "jogo de futebol terça às 22h" = próxima terça-feira
        - Sempre calcule datas relativas corretamente com base na data atual, assumindo a próxima ocorrência se não for passado.
        - Para dias da semana, use a próxima data futura se não especificado o mês/ano.
        - Exemplo: Se hoje é sábado 10/10/2025, "terça" deve ser 13/10/2025.
      
        ${context ? `Contexto anterior: ${context}` : ''}`;
        const completion = await openai.chat.completions.create({
            model: MODEL,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: input }
            ],
            temperature: 0.3,
            max_tokens: 1000,
            response_format: { type: 'json_object' }
        });
        const response = completion.choices[0].message.content;
        return JSON.parse(response);
    } catch (error) {
        console.error('Erro na IA:', error.message);
        return null;
    }
}

// Detecta conflitos de horário
async function detectarConflitos(userId, data, horaInicio, horaFim, excludeId = null) {
    try {
        let query = 'SELECT * FROM compromissos WHERE user_id = ? AND data = ? AND status = "ativo"';
        const params = [userId, data];
       
        if (excludeId) {
            query += ' AND id != ?';
            params.push(excludeId);
        }
       
        const rows = await allPromise(query, params);
       
        const conflitos = [];
        const [h1, m1] = horaInicio.split(':').map(Number);
        const inicio1 = h1 * 60 + m1;
        const fim1 = horaFim ? horaFim.split(':').map(Number).reduce((h, m) => h * 60 + m) : inicio1 + 60;
       
        rows.forEach(row => {
            const [h2, m2] = row.hora.split(':').map(Number);
            const inicio2 = h2 * 60 + m2;
            const fim2 = row.hora_fim ?
                row.hora_fim.split(':').map(Number).reduce((h, m) => h * 60 + m) :
                inicio2 + 60;
           
            if (inicio1 < fim2 && fim1 > inicio2) {
                conflitos.push(row);
            }
        });
       
        return conflitos;
    } catch (err) {
        throw err;
    }
}

// Gera estatísticas
async function gerarEstatisticas(userId, periodo = 'semana') {
    return new Promise(async (resolve, reject) => {
        try {
            const now = new Date();
            const dates = [];
            let filterFuture = true;
            if (periodo === 'dia') {
                dates.push(formatDate(now));
            } else if (periodo === 'semana') {
                for (let i = 0; i < 7; i++) {
                    const date = new Date(now);
                    date.setDate(date.getDate() + i);
                    dates.push(formatDate(date));
                }
            } else if (periodo === 'mes') {
                const firstDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
                const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0);
                for (let d = new Date(firstDay); d <= lastDay; d.setDate(d.getDate() + 1)) {
                    dates.push(formatDate(new Date(d)));
                }
                filterFuture = false;
            }
            const placeholders = dates.map(() => '?').join(',');
            const query = `
                SELECT categoria, COUNT(*) as total
                FROM compromissos
                WHERE user_id = ? AND data IN (${placeholders})
                AND status = 'ativo'
                ${filterFuture ? `AND data >= ?` : ''}
                GROUP BY categoria
            `;
            const params = [userId, ...dates];
            if (filterFuture) params.push(formatDate(now));
            const rows = await allPromise(query, params);
            resolve(rows);
        } catch (err) {
            console.error('Erro nas estatísticas:', err);
            reject(err);
        }
    });
}

// Função para criar compromissos recorrentes
async function criarRecorrencia(userId, compromisso, tipo) {
    const promises = [];
    const [day, month, year] = compromisso.data.split('/').map(Number);
    let currentDate = new Date(year, month - 1, day);
   
    for (let i = 1; i <= 12; i++) {
        if (tipo === 'diaria') {
            currentDate.setDate(currentDate.getDate() + 1);
        } else if (tipo === 'semanal') {
            currentDate.setDate(currentDate.getDate() + 7);
        } else if (tipo === 'mensal') {
            currentDate.setMonth(currentDate.getMonth() + 1);
        } else if (tipo === 'anual') {
            currentDate.setFullYear(currentDate.getFullYear() + 1);
        }
       
        if (isNaN(currentDate.getTime())) {
            console.warn(`Data inválida na recorrência: ${tipo}, iteração ${i}`);
            continue;
        }
       
        const novaData = formatDate(currentDate);
       
        promises.push(runPromise(
            `INSERT INTO compromissos (user_id, data, hora, hora_fim, descricao, categoria, local, participantes, recorrencia, lembrete_personalizado)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, novaData, compromisso.hora, compromisso.hora_fim, compromisso.descricao,
             compromisso.categoria, compromisso.local,
             compromisso.participantes, tipo, compromisso.lembrete_personalizado]
        ));
    }
   
    await Promise.all(promises);
}

// Função corrigida para verificar pagamento no MySQL
async function verificarPagamento(email) {
    let connection;
    try {
        connection = await getMySQLConnection();
       
        const now = new Date();
        const nowMysql = now.toISOString().slice(0, 19).replace('T', ' ');
       
        const [rows] = await connection.execute(
            'SELECT * FROM clientes WHERE email = ? AND CAST(expires_at AS DATETIME) > ?',
            [email, nowMysql]
        );
       
        console.log(`🔍 Debug: Buscando e-mail "${email}" com data atual "${nowMysql}"`);
       
        return rows.length > 0 ? rows[0] : null;
    } catch (error) {
        console.error('❌ Erro ao verificar pagamento:', error.message);
        return null;
    } finally {
        if (connection) await connection.end();
    }
}

// Função de lembretes
function scheduleReminders() {
    // Lista diária personalizada por usuário
    cron.schedule('0 7 * * *', async () => {
        try {
            const users = await allPromise('SELECT user_id FROM usuarios WHERE subscription_status IN ("teste", "pago")');
           
            for (const user of users) {
                const userId = user.user_id;
                const now = new Date();
                const dataStr = formatDate(now);
               
                const rows = await allPromise('SELECT * FROM compromissos WHERE user_id = ? AND data = ? AND status = "ativo" ORDER BY hora', [userId, dataStr]);
               
                if (rows.length === 0) {
                    await sleep(3000);
                    await client.sendMessage(userId, `🌅 Bom dia!\n\n📅 Você não tem compromissos agendados para hoje (${dataStr}).\n\nAproveite o dia livre! 🎉`);
                    continue;
                }
               
                let mensagem = `🌅 Bom dia! Aqui está sua agenda para hoje:\n\n📅 *${dataStr}*\n\n`;
                let totalCompromissos = rows.length;
                let horasOcupadas = 0;
               
                const porCategoria = {};
                rows.forEach(row => {
                    if (!porCategoria[row.categoria]) {
                        porCategoria[row.categoria] = [];
                    }
                    porCategoria[row.categoria].push(row);
                   
                    if (row.hora_fim) {
                        const [h1, m1] = row.hora.split(':').map(Number);
                        const [h2, m2] = row.hora_fim.split(':').map(Number);
                        horasOcupadas += ((h2 * 60 + m2) - (h1 * 60 + m1)) / 60;
                    } else {
                        horasOcupadas += 1;
                    }
                });
               
                for (const [cat, items] of Object.entries(porCategoria)) {
                    mensagem += `${CATEGORIAS[cat]} *${cat.charAt(0).toUpperCase() + cat.slice(1)}*\n`;
                    items.forEach(item => {
                        mensagem += `${item.hora}`;
                        if (item.hora_fim) mensagem += `-${item.hora_fim}`;
                        mensagem += ` → ${item.descricao}`;
                        if (item.local) mensagem += ` 📍 ${item.local}`;
                        if (item.participantes) mensagem += ` 👥 ${item.participantes}`;
                        mensagem += '\n';
                    });
                    mensagem += '\n';
                }
               
                mensagem += `📊 *Resumo do dia:*\n`;
                mensagem += `• Total: ${totalCompromissos} compromisso(s)\n`;
                mensagem += `• Tempo ocupado: ~${horasOcupadas.toFixed(1)}h\n`;
                mensagem += `• Tempo livre: ~${(24 - horasOcupadas).toFixed(1)}h\n\n`;
                mensagem += `💪 Tenha um dia produtivo!`;
               
                await sleep(3000);
                await client.sendMessage(userId, mensagem);
            }
        } catch (err) {
            console.error(`Erro ao listar compromissos diários:`, err);
        }
    }, { timezone: 'America/Sao_Paulo' });

    // Lembretes individuais por usuário
    cron.schedule('*/1 * * * *', async () => {
        try {
            const users = await allPromise('SELECT user_id FROM usuarios WHERE subscription_status IN ("teste", "pago")');
           
            const now = new Date();
            const dataStr = formatDate(now);
           
            for (const user of users) {
                const userId = user.user_id;
                const rows = await allPromise('SELECT * FROM compromissos WHERE user_id = ? AND data = ? AND status = "ativo"', [userId, dataStr]);
               
                rows.forEach(row => {
                    const [hours, minutes] = row.hora.split(':').map(Number);
                    const appointmentTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes);
                    const timeDiff = (appointmentTime - now) / (1000 * 60);
                   
                    if (row.lembrete_personalizado) {
                        const lembreteMinutos = parseInt(row.lembrete_personalizado);
                        if (timeDiff > lembreteMinutos - 1 && timeDiff <= lembreteMinutos + 1) {
                            checkAndSendReminder(userId, row, `custom_${lembreteMinutos}`,
                                `⏰ *Lembrete Personalizado*\n\n${CATEGORIAS[row.categoria]} ${row.descricao}\n🕒 Horário: ${row.hora}\n⏳ Em ${lembreteMinutos} minutos!\n${row.local ? `📍 Local: ${row.local}` : ''}`);
                        }
                    }
                   
                    const reminderTimes = [
                        { min: 58, max: 62, type: '1h', message: '⏰ *Lembrete de 1 hora*' },
                        { min: 28, max: 32, type: '30min', message: '⚠️ *Lembrete de 30 minutos*' },
                        { min: 13, max: 17, type: '15min', message: '🔔 *Lembrete de 15 minutos*' },
                        { min: 4, max: 6, type: '5min', message: '🚨 *ATENÇÃO: 5 minutos!*' }
                    ];
                   
                    reminderTimes.forEach(({ min, max, type, message }) => {
                        if (timeDiff > min && timeDiff <= max) {
                            const fullMessage = `${message}\n\n${CATEGORIAS[row.categoria]} ${row.descricao}\n🕒 Horário: ${row.hora}${row.hora_fim ? `-${row.hora_fim}` : ''}\n${row.local ? `📍 Local: ${row.local}\n` : ''}${row.participantes ? `👥 Participantes: ${row.participantes}` : ''}`;
                            checkAndSendReminder(userId, row, type, fullMessage);
                        }
                    });
                });
            }
        } catch (err) {
            console.error('Erro ao verificar lembretes:', err);
        }
    }, { timezone: 'America/Sao_Paulo' });

    // Relatório semanal por usuário
    cron.schedule('0 18 * * 0', async () => {
        try {
            const users = await allPromise('SELECT user_id FROM usuarios WHERE subscription_status IN ("teste", "pago")');
           
            for (const user of users) {
                const userId = user.user_id;
                const stats = await gerarEstatisticas(userId, 'semana');
                let mensagem = '📊 *Relatório Semanal*\n\n';
               
                const total = stats.reduce((sum, s) => sum + s.total, 0);
                mensagem += `Total de compromissos: ${total}\n\n`;
               
                if (stats.length > 0) {
                    mensagem += '*Por categoria:*\n';
                    stats.forEach(stat => {
                        const percent = ((stat.total / total) * 100).toFixed(1);
                        mensagem += `${CATEGORIAS[stat.categoria]} ${stat.categoria}: ${stat.total} (${percent}%)\n`;
                    });
                }
               
                await sleep(3000);
                await client.sendMessage(userId, mensagem);
            }
        } catch (err) {
            console.error('Erro no relatório semanal:', err);
        }
    }, { timezone: 'America/Sao_Paulo' });

    // Verificar expiração do teste grátis e assinaturas pagas (unificado)
    cron.schedule('0 8 * * *', async () => {
        try {
            const now = new Date();
            const nowIso = now.toISOString();
            
            // Usuários em teste expirados
            const testUsers = await allPromise('SELECT user_id FROM usuarios WHERE subscription_status = "teste" AND trial_end <= ?', [nowIso]);
            for (const user of testUsers) {
                const mensagem = `⚠️ *Seu teste grátis expirou!*\n\n` +
                    `Para continuar usando o Bot Agenda Pro, faça o pagamento de *R$ 19,90* para liberar o acesso por 1 mês.\n\n` +
                    `💳 *Pague agora*: ${CHECKOUT_LINK}\n\n` +
                    `Se você já pagou, envie o e-mail cadastrado no pagamento para verificarmos.\n\n` +
                    `Qualquer dúvida, contate o suporte: ${SUPPORT_NUMBER}`;
                await sleep(3000);
                await client.sendMessage(user.user_id, mensagem);
                await runPromise('UPDATE usuarios SET subscription_status = "bloqueado" WHERE user_id = ?', [user.user_id]);
            }

            // Usuários pagos expirados
            const paidUsers = await allPromise('SELECT user_id FROM usuarios WHERE subscription_status = "pago" AND subscription_end <= ?', [nowIso]);
            for (const user of paidUsers) {
                const mensagem = `⚠️ *Sua assinatura expirou!*\n\n` +
                    `Para continuar usando o Bot Agenda Pro, renove sua assinatura por *R$ 19,90* para mais 1 mês.\n\n` +
                    `💳 *Pague agora*: ${CHECKOUT_LINK}\n\n` +
                    `Se você já pagou, envie o e-mail cadastrado no pagamento para verificarmos.\n\n` +
                    `Qualquer dúvida, contate o suporte: ${SUPPORT_NUMBER}`;
                await sleep(3000);
                await client.sendMessage(user.user_id, mensagem);
                await runPromise('UPDATE usuarios SET subscription_status = "bloqueado" WHERE user_id = ?', [user.user_id]);
            }
        } catch (err) {
            console.error('Erro na verificação de expirações:', err);
        }
    }, { timezone: 'America/Sao_Paulo' });
}

async function checkAndSendReminder(userId, row, type, message) {
    try {
        const sent = await getPromise('SELECT * FROM lembretes_enviados WHERE user_id = ? AND compromisso_id = ? AND tipo_lembrete = ?',
            [userId, row.id, type]);
        if (!sent) {
            console.log(`Enviando lembrete ${type} para ${userId}: ${row.descricao}`);
            await sleep(3000);
            await client.sendMessage(userId, message);
            await runPromise('INSERT INTO lembretes_enviados (user_id, compromisso_id, tipo_lembrete) VALUES (?, ?, ?)',
                [userId, row.id, type]);
        }
    } catch (err) {
        console.error(`Erro ao verificar/enviar lembrete ${type} para ${userId}:`, err);
    }
}

// Processar mensagens
client.on('message', async (message) => {
    const userId = message.from;
    if (message.fromMe) return;

    try {
        // Verificar se usuário existe
        let user = await getPromise('SELECT * FROM usuarios WHERE user_id = ?', [userId]);
        // Novo usuário: criar registro com teste grátis
        if (!user) {
            const now = new Date();
            const trialEnd = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000); // 2 dias
            await runPromise(
                'INSERT INTO usuarios (user_id, subscription_status, trial_start, trial_end) VALUES (?, ?, ?, ?)',
                [userId, 'teste', now.toISOString(), trialEnd.toISOString()]
            );
            const welcomeMessage = `👋 *Bem-vindo ao Bot Agenda Pro!*\n\n` +
                `🎉 Você está no *teste grátis de 2 dias* com acesso total às funções!\n\n` +
                `📅 Agende compromissos como: "agendar reunião com João amanhã às 14h"\n` +
                `Ou simplesmente: "jogo de futebol terça às 22h" (o bot reconhecerá automaticamente)\n` +
                `📋 Veja seus compromissos com: "listar"\n` +
                `📊 Veja estatísticas com: "stats"\n\n` +
                `Dicas para usar:\n` +
                `• Use datas relativas como "amanhã", "próxima terça" – o bot calcula com base no dia atual.\n` +
                `• Para lembretes: "lembrar de escovar os dentes às 23h"\n` +
                `• Adicione detalhes: "agendar médico quinta 10h no Hospital São Lucas"\n` +
                `• O bot detecta conflitos e envia lembretes automáticos.\n\n` +
                `Digite "ajuda" para mais comandos. Aproveite! Após 2 dias, você pode continuar por apenas R$ 19,90/mês.`;
            await sleep(3000);
            await client.sendMessage(userId, welcomeMessage);
            return;
        }

        const texto = message.body.trim();
        const textoLower = texto.toLowerCase();

        // Verificar status de assinatura
        if (user.subscription_status === 'bloqueado') {
            // Verificar se a mensagem contém um e-mail
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            if (emailRegex.test(texto)) {
                const pagamento = await verificarPagamento(texto);
                if (pagamento) {
                    const subscriptionEnd = new Date(pagamento.expires_at);
                    await runPromise(
                        'UPDATE usuarios SET subscription_status = ?, subscription_end = ?, email = ? WHERE user_id = ?',
                        ['pago', subscriptionEnd.toISOString(), texto, userId]
                    );
                    await sleep(3000);
                    await client.sendMessage(userId,
                        `✅ *Pagamento confirmado!*\n\n` +
                        `Seu acesso ao Bot Agenda Pro foi liberado até ${formatDate(subscriptionEnd)}.\n` +
                        `Continue usando todos os recursos! 😊`
                    );
                } else {
                    await sleep(3000);
                    await client.sendMessage(userId,
                        `❌ Não encontramos um pagamento válido para o e-mail *${texto}*.\n\n` +
                        `Verifique se digitou o e-mail corretamente ou contate o suporte: ${SUPPORT_NUMBER}\n\n` +
                        `Para pagar, acesse: ${CHECKOUT_LINK}`
                    );
                }
                return;
            }
            await sleep(3000);
            await client.sendMessage(userId,
                `⚠️ *Seu acesso expirou!*\n\n` +
                `Para continuar usando o Bot Agenda Pro, faça o pagamento de *R$ 19,90* para 1 mês.\n\n` +
                `💳 *Pague agora*: ${CHECKOUT_LINK}\n\n` +
                `Se você já pagou, envie o e-mail cadastrado no pagamento para verificarmos.\n\n` +
                `Qualquer dúvida, contate o suporte: ${SUPPORT_NUMBER}`
            );
            return;
        }

        // Atualiza contexto da conversa
        const userContext = conversationContext.get(userId) || { lastMessage: '', timestamp: Date.now() };
        if (Date.now() - userContext.timestamp > CONTEXT_TIMEOUT) {
            userContext.lastMessage = '';
        }

        // Comandos de ajuda
        if (textoLower === 'ajuda' || textoLower === 'comandos' || textoLower === 'help') {
            const helpMessage = `🤖 *Bot Agenda Pro - Tutorial e Comandos*\n\n` +
                `📝 *Adicionar compromisso:*\n` +
                `• Mensagem natural: "agendar reunião com João amanhã às 14h" ou simplesmente "jogo de futebol terça às 22h" (o bot calcula a próxima terça automaticamente).\n` +
                `• Com detalhes: "dentista quinta 10h no Hospital São Lucas"\n` +
                `• Lembretes: "lembrar de escovar os dentes às 23h" (detectado automaticamente).\n\n` +
                `📋 *Listar compromissos:*\n` +
                `• listar → todos os compromissos\n` +
                `• listar hoje → compromissos de hoje\n` +
                `• listar amanhã → compromissos de amanhã\n` +
                `• listar semana → próximos 7 dias\n\n` +
                `🗑️ *Deletar:*\n` +
                `• deletar [ID]\n\n` +
                `📊 *Estatísticas:*\n` +
                `• stats → estatísticas da semana\n\n` +
                `⚙️ *Configurações:*\n` +
                `• preferencias → ver/editar preferências\n\n` +
                `💡 *Dicas de Uso:*\n` +
                `• O bot reconhece datas relativas como "amanhã", "próxima terça" – sempre usa a próxima data futura.\n` +
                `• Use categorias: trabalho, médico, pessoal, etc. (o bot sugere se não especificar).\n` +
                `• Adicione local e participantes para mais detalhes.\n` +
                `• Configure lembretes personalizados: "lembrete 30 minutos antes".\n` +
                `• O bot envia lembretes automáticos e detecta conflitos de horário.\n` +
                `• Exemplos: "agendar consulta médica na sexta" ou "festa de aniversário sábado às 20h no clube".`;
           
            await sleep(3000);
            await message.reply(helpMessage);
            return;
        }

        // Estatísticas
        if (textoLower === 'stats' || textoLower === 'estatisticas' || textoLower === 'estatística') {
            try {
                const result = await getPromise('SELECT COUNT(*) as total FROM compromissos WHERE user_id = ? AND status = "ativo"', [userId]);
               
                if (!result) {
                    await sleep(3000);
                    await message.reply('❌ Erro ao buscar estatísticas.');
                    return;
                }
               
                if (result.total === 0) {
                    await sleep(3000);
                    await message.reply('📊 Nenhum compromisso ativo no momento.\n\nAdicione compromissos para ver estatísticas!');
                    return;
                }
               
                const stats = await gerarEstatisticas(userId, 'semana');
                const statsHoje = await gerarEstatisticas(userId, 'dia');
                const statsMes = await gerarEstatisticas(userId, 'mes');
               
                let mensagem = '📊 *Estatísticas Completas*\n\n';
               
                mensagem += `📂 *Total no sistema:* ${result.total} compromisso(s)\n\n`;
               
                const totalHoje = statsHoje.reduce((sum, s) => sum + s.total, 0);
                mensagem += `📅 *Hoje:* ${totalHoje} compromisso(s)\n`;
               
                const totalSemana = stats.reduce((sum, s) => sum + s.total, 0);
                mensagem += `📅 *Próximos 7 dias:* ${totalSemana} compromisso(s)\n`;
               
                const totalMes = statsMes.reduce((sum, s) => sum + s.total, 0);
                mensagem += `📅 *Este mês:* ${totalMes} compromisso(s)\n\n`;
               
                if (totalSemana > 0) {
                    mensagem += '*Distribuição por categoria (próximos 7 dias):*\n\n';
                    stats.forEach(stat => {
                        const percent = ((stat.total / totalSemana) * 100).toFixed(1);
                        const barra = '█'.repeat(Math.floor(percent / 10)) + '░'.repeat(10 - Math.floor(percent / 10));
                        mensagem += `${CATEGORIAS[stat.categoria]} ${stat.categoria}\n`;
                        mensagem += `${barra} ${stat.total} (${percent}%)\n\n`;
                    });
                }
               
                await sleep(3000);
                await message.reply(mensagem);
            } catch (error) {
                console.error('Erro ao gerar estatísticas:', error);
                await sleep(3000);
                await message.reply('❌ Erro ao gerar estatísticas.');
            }
            return;
        }

        // Listar compromissos
        if (textoLower.startsWith('listar')) {
            try {
                const filtro = textoLower.substring(6).trim();
                let query = 'SELECT * FROM compromissos WHERE user_id = ? AND status = "ativo"';
                let params = [userId];
                let titulo = '📅 *Todos os Compromissos*';
               
                if (filtro === 'hoje') {
                    const hoje = new Date();
                    const dataStr = formatDate(hoje);
                    query += ' AND data = ?';
                    params.push(dataStr);
                    titulo = `📅 *Compromissos de Hoje (${dataStr})*`;
                } else if (filtro === 'amanhã' || filtro === 'amanha') {
                    const amanha = new Date();
                    amanha.setDate(amanha.getDate() + 1);
                    const dataStr = formatDate(amanha);
                    query += ' AND data = ?';
                    params.push(dataStr);
                    titulo = `📅 *Compromissos de Amanhã (${dataStr})*`;
                } else if (filtro === 'semana') {
                    const dates = [];
                    for (let i = 0; i < 7; i++) {
                        const date = new Date();
                        date.setDate(date.getDate() + i);
                        dates.push(formatDate(date));
                    }
                    const placeholders = dates.map(() => '?').join(',');
                    query += ` AND data IN (${placeholders})`;
                    params.push(...dates);
                    titulo = '📅 *Compromissos dos Próximos 7 Dias*';
                }
               
                query += ' ORDER BY substr(data, 7, 4) || substr(data, 4, 2) || substr(data, 1, 2), hora';
               
                const rows = await allPromise(query, params);
               
                if (rows.length === 0) {
                    await sleep(3000);
                    await message.reply(`${titulo}\n\nNenhum compromisso encontrado.`);
                    return;
                }
               
                let lista = `${titulo}\n`;
                lista += `_Total: ${rows.length} compromisso(s)_\n`;
                let currentDate = '';
               
                rows.forEach(row => {
                    if (row.data !== currentDate) {
                        currentDate = row.data;
                        const [d, m, y] = currentDate.split('/').map(Number);
                        const date = new Date(y, m - 1, d);
                        const diasSemana = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
                        const diaSemana = diasSemana[date.getDay()];
                        lista += `\n📆 *${currentDate} (${diaSemana})*\n`;
                    }
                   
                    lista += `\nID: ${row.id}\n`;
                    lista += `${CATEGORIAS[row.categoria]} ${row.hora}`;
                    if (row.hora_fim) lista += `-${row.hora_fim}`;
                    lista += ` → ${row.descricao}\n`;
                    if (row.local) lista += `📍 ${row.local}\n`;
                    if (row.participantes) lista += `👥 ${row.participantes}\n`;
                });
               
                await sleep(3000);
                await message.reply(lista);
            } catch (err) {
                console.error('Erro ao listar:', err);
                await sleep(3000);
                await message.reply('❌ Erro ao listar compromissos.');
            }
            return;
        }

        // Deletar compromisso
        if (textoLower.startsWith('deletar ')) {
            try {
                const id = parseInt(textoLower.substring(8));
                if (isNaN(id)) {
                    await sleep(3000);
                    await message.reply('❌ ID inválido! Use: deletar [número]');
                    return;
                }
               
                const row = await getPromise('SELECT * FROM compromissos WHERE user_id = ? AND id = ? AND status = "ativo"', [userId, id]);
                if (!row) {
                    await sleep(3000);
                    await message.reply('❌ Compromisso não encontrado!');
                    return;
                }
               
                await runPromise('UPDATE compromissos SET status = "cancelado", updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND id = ?', [userId, id]);
                await runPromise('DELETE FROM lembretes_enviados WHERE user_id = ? AND compromisso_id = ?', [userId, id]);
               
                await sleep(3000);
                await message.reply(
                    `✅ *Compromisso cancelado!*\n\n` +
                    `📅 ${row.data} às ${row.hora}\n` +
                    `📝 ${row.descricao}\n\n` +
                    `_Compromisso ID ${id} foi cancelado com sucesso._`
                );
            } catch (err) {
                console.error('Erro ao cancelar:', err);
                await sleep(3000);
                await message.reply('❌ Erro ao cancelar compromisso!');
            }
            return;
        }

        // Editar compromisso
        if (textoLower.startsWith('editar ')) {
            try {
                const parts = textoLower.substring(7).split(' ');
                const id = parseInt(parts[0]);
               
                if (isNaN(id)) {
                    await sleep(3000);
                    await message.reply('❌ Use: editar [ID] [nova informação]');
                    return;
                }
               
                const novaInfo = texto.substring(texto.indexOf(' ', 7) + 1);
               
                const row = await getPromise('SELECT * FROM compromissos WHERE user_id = ? AND id = ? AND status = "ativo"', [userId, id]);
                if (!row) {
                    await sleep(3000);
                    await message.reply('❌ Compromisso não encontrado!');
                    return;
                }
               
                const extracted = await extrairComIA(novaInfo, `Compromisso atual: ${row.descricao} em ${row.data} às ${row.hora}`);
               
                if (!extracted) {
                    await sleep(3000);
                    await message.reply('❌ Não consegui entender as alterações.');
                    return;
                }
               
                const updates = [];
                const values = [];
               
                if (extracted.data) {
                    updates.push('data = ?');
                    values.push(extracted.data);
                }
                if (extracted.hora) {
                    updates.push('hora = ?');
                    values.push(extracted.hora);
                }
                if (extracted.descricao) {
                    updates.push('descricao = ?');
                    values.push(extracted.descricao);
                }
                if (extracted.local) {
                    updates.push('local = ?');
                    values.push(extracted.local);
                }
                if (extracted.categoria) {
                    updates.push('categoria = ?');
                    values.push(extracted.categoria);
                }
               
                if (updates.length === 0) {
                    await sleep(3000);
                    await message.reply('❌ Nenhuma alteração identificada.');
                    return;
                }
               
                updates.push('updated_at = CURRENT_TIMESTAMP');
                values.push(userId, id);
               
                const updateQuery = `UPDATE compromissos SET ${updates.join(', ')} WHERE user_id = ? AND id = ?`;
               
                await runPromise(updateQuery, values);
                await runPromise('DELETE FROM lembretes_enviados WHERE user_id = ? AND compromisso_id = ?', [userId, id]);
               
                await sleep(3000);
                await message.reply(`✅ *Compromisso atualizado!*\n\nID: ${id}\nUse "listar" para ver as alterações.`);
            } catch (err) {
                console.error('Erro ao atualizar:', err);
                await sleep(3000);
                await message.reply('❌ Erro ao atualizar compromisso!');
            }
            return;
        }

        // Buscar horários livres
        if (textoLower.includes('horario livre') || textoLower.includes('quando posso')) {
            try {
                const targetDate = new Date();
                const dataStr = formatDate(targetDate);
               
                const rows = await allPromise('SELECT hora, hora_fim FROM compromissos WHERE user_id = ? AND data = ? AND status = "ativo" ORDER BY hora', [userId, dataStr]);
               
                const horariosOcupados = [];
                rows.forEach(row => {
                    const [h1, m1] = row.hora.split(':').map(Number);
                    const inicio = h1 * 60 + m1;
                    const fim = row.hora_fim ?
                        row.hora_fim.split(':').map(Number).reduce((h, m) => h * 60 + m) :
                        inicio + 60;
                    horariosOcupados.push({ inicio, fim });
                });
               
                const horariosLivres = [];
                let current = 8 * 60;
                const endDay = 18 * 60;
               
                horariosOcupados.forEach(({ inicio, fim }) => {
                    if (current < inicio) {
                        horariosLivres.push({
                            inicio: `${Math.floor(current / 60).toString().padStart(2, '0')}:${(current % 60).toString().padStart(2, '0')}`,
                            fim: `${Math.floor(inicio / 60).toString().padStart(2, '0')}:${(inicio % 60).toString().padStart(2, '0')}`
                        });
                    }
                    current = Math.max(current, fim);
                });
               
                if (current < endDay) {
                    horariosLivres.push({
                        inicio: `${Math.floor(current / 60).toString().padStart(2, '0')}:${(current % 60).toString().padStart(2, '0')}`,
                        fim: '18:00'
                    });
                }
               
                if (horariosLivres.length === 0) {
                    await sleep(3000);
                    await message.reply(`❌ Não há horários livres hoje (${dataStr}) das 8h às 18h.`);
                    return;
                }
               
                let mensagem = `🕐 *Horários livres hoje (${dataStr}):*\n\n`;
                horariosLivres.forEach(slot => {
                    mensagem += `✅ ${slot.inicio} até ${slot.fim}\n`;
                });
               
                await sleep(3000);
                await message.reply(mensagem);
            } catch (err) {
                await sleep(3000);
                await message.reply('❌ Erro ao buscar horários.');
            }
            return;
        }

        // Ver data específica
        if (textoLower.startsWith('ver ')) {
            try {
                const dataQuery = textoLower.substring(4).trim();
                let targetDate;
               
                const parsedDate = chrono.pt.parseDate(dataQuery);
                if (parsedDate) {
                    targetDate = formatDate(parsedDate);
                } else if (/\d{2}\/\d{2}(?:\/\d{4})?/.test(dataQuery)) {
                    if (dataQuery.length === 5) {
                        targetDate = `${dataQuery}/${new Date().getFullYear()}`;
                    } else {
                        targetDate = dataQuery;
                    }
                } else {
                    await sleep(3000);
                    await message.reply('❌ Data inválida! Use: "ver 30/09" ou "ver próxima segunda"');
                    return;
                }
               
                const rows = await allPromise('SELECT * FROM compromissos WHERE user_id = ? AND data = ? AND status = "ativo" ORDER BY hora', [userId, targetDate]);
               
                if (rows.length === 0) {
                    await sleep(3000);
                    await message.reply(`📅 Nenhum compromisso em ${targetDate}.`);
                    return;
                }
               
                let mensagem = `📅 *Compromissos em ${targetDate}*\n\n`;
                rows.forEach(row => {
                    mensagem += `${row.hora} - ${row.descricao}\n`;
                    if (row.local) mensagem += ` 📍 ${row.local}\n`;
                });
               
                await sleep(3000);
                await message.reply(mensagem);
            } catch (err) {
                await sleep(3000);
                await message.reply('❌ Erro ao buscar compromissos.');
            }
            return;
        }

        // Resumo do mês
        if (textoLower === 'resumo mes' || textoLower === 'resumo mês') {
            try {
                const now = new Date();
                const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
                const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0);
                const dates = [];
               
                for (let d = new Date(firstDay); d <= lastDay; d.setDate(d.getDate() + 1)) {
                    dates.push(formatDate(new Date(d)));
                }
               
                const placeholders = dates.map(() => '?').join(',');
                const rows = await allPromise(
                    `SELECT data, COUNT(*) as total FROM compromissos
                     WHERE user_id = ? AND data IN (${placeholders}) AND status = "ativo"
                     GROUP BY data ORDER BY substr(data, 7, 4) || substr(data, 4, 2) || substr(data, 1, 2)`,
                    [userId, ...dates]
                );
               
                const meses = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
                              'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
                let mensagem = `📊 *Resumo de ${meses[now.getMonth()]} ${now.getFullYear()}*\n\n`;
               
                const totalMes = rows.reduce((sum, row) => sum + row.total, 0);
                mensagem += `Total de compromissos: ${totalMes}\n\n`;
               
                if (rows.length > 0) {
                    mensagem += '*Dias com compromissos:*\n';
                    rows.forEach(row => {
                        const [d, m, y] = row.data.split('/').map(Number);
                        const date = new Date(y, m - 1, d);
                        const diasSemana = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
                        mensagem += `• ${row.data} (${diasSemana[date.getDay()]}): ${row.total} compromisso(s)\n`;
                    });
                }
               
                await sleep(3000);
                await message.reply(mensagem);
            } catch (err) {
                await sleep(3000);
                await message.reply('❌ Erro ao gerar resumo.');
            }
            return;
        }

        // Processar novo compromisso
        const palavrasChave = ['agendar', 'lembrar', 'lembrete', 'compromisso', 'reunião', 'médico', 'dentista',
                              'encontro', 'consulta', 'prova', 'exame', 'entrevista', 'apresentação', 'jogo', 'futebol',
                              'amanhã', 'depois de amanhã', 'segunda', 'terça', 'quarta', 'quinta',
                              'sexta', 'sábado', 'domingo', 'às', 'horas', ':00'];
       
        const isCompromisso = palavrasChave.some(palavra => textoLower.includes(palavra));
       
        if (isCompromisso || userContext.lastMessage.includes('compromisso')) {
            const extracted = await extrairComIA(texto, userContext.lastMessage);
           
            if (!extracted || !extracted.data || !extracted.hora) {
                userContext.lastMessage = texto;
                userContext.timestamp = Date.now();
                conversationContext.set(userId, userContext);
               
                await sleep(3000);
                await message.reply(
                    '🤔 Entendi que você quer agendar algo, mas preciso de mais informações:\n\n' +
                    '• Qual a data? (ex: 30/09, amanhã, próxima terça)\n' +
                    '• Qual o horário? (ex: 14:00, 2 da tarde)\n' +
                    '• O que é o compromisso?\n\n' +
                    'Envie tudo em uma mensagem, por exemplo:\n' +
                    '"Agendar reunião com João amanhã às 14h no escritório" ou "jogo de futebol terça às 22h"'
                );
                return;
            }
           
            const { data: dataStr, hora: horaStr, hora_fim, descricao, categoria, local, participantes, recorrencia, lembrete_personalizado } = extracted;
           
            const [day, month, year] = dataStr.split('/').map(Number);
            const date = new Date(year, month - 1, day);
            const [hours, minutes] = horaStr.split(':').map(Number);
            const appointmentTime = new Date(year, month - 1, day, hours, minutes);
            const now = new Date();
           
            if (isNaN(date.getTime())) {
                await sleep(3000);
                await message.reply('❌ Data inválida! Use o formato DD/MM/AAAA');
                return;
            }
           
            if (appointmentTime < now) {
                await sleep(3000);
                await message.reply('❌ Não posso marcar compromissos no passado!');
                return;
            }
           
            const conflitos = await detectarConflitos(userId, dataStr, horaStr, hora_fim);
           
            if (conflitos.length > 0) {
                let mensagemConflito = '⚠️ *Atenção: Conflito de horário detectado!*\n\n';
                conflitos.forEach(c => {
                    mensagemConflito += `• ${c.hora} - ${c.descricao}\n`;
                });
                mensagemConflito += '\nDeseja marcar mesmo assim? Responda "sim" ou "não".';
               
                userContext.pendingAppointment = extracted;
                userContext.lastMessage = 'conflito_detectado';
                conversationContext.set(userId, userContext);
               
                await sleep(3000);
                await message.reply(mensagemConflito);
                return;
            }
           
            const result = await runPromise(
                `INSERT INTO compromissos (user_id, data, hora, hora_fim, descricao, categoria, local, participantes, recorrencia, lembrete_personalizado)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [userId, dataStr, horaStr, hora_fim, descricao, categoria || 'geral',
                 local, participantes, recorrencia, lembrete_personalizado]
            );
           
            const id = result.lastID;
           
            if (recorrencia) {
                await criarRecorrencia(userId, extracted, recorrencia);
            }
           
            let confirmacao = `✅ *Compromisso agendado com sucesso!*\n\n`;
            confirmacao += `🆔 ID: ${id}\n`;
            confirmacao += `📅 Data: ${dataStr}\n`;
            confirmacao += `🕐 Horário: ${horaStr}${hora_fim ? `-${hora_fim}` : ''}\n`;
            confirmacao += `${CATEGORIAS[categoria || 'geral']} Categoria: ${categoria || 'geral'}\n`;
            confirmacao += `📝 Descrição: ${descricao}\n`;
           
            if (local) confirmacao += `📍 Local: ${local}\n`;
            if (participantes) confirmacao += `👥 Participantes: ${participantes}\n`;
            if (recorrencia) confirmacao += `🔄 Recorrência: ${recorrencia}\n`;
            if (lembrete_personalizado) confirmacao += `⏰ Lembrete: ${lembrete_personalizado} minutos antes\n`;
           
            confirmacao += `\n_Você receberá lembretes automáticos!_`;
           
            await sleep(3000);
            await message.reply(confirmacao);
           
            conversationContext.delete(userId);
        } else if (userContext.lastMessage === 'conflito_detectado' && (textoLower === 'sim' || textoLower === 's')) {
            try {
                const extracted = userContext.pendingAppointment;
               
                const result = await runPromise(
                    `INSERT INTO compromissos (user_id, data, hora, hora_fim, descricao, categoria, local, participantes, recorrencia, lembrete_personalizado)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [userId, extracted.data, extracted.hora, extracted.hora_fim, extracted.descricao,
                     extracted.categoria || 'geral',
                     extracted.local, extracted.participantes, extracted.recorrencia, extracted.lembrete_personalizado]
                );
               
                await sleep(3000);
                await message.reply(`✅ Compromisso marcado mesmo com conflito!\nID: ${result.lastID}`);
                conversationContext.delete(userId);
            } catch (err) {
                await sleep(3000);
                await message.reply('❌ Erro ao salvar compromisso!');
            }
        } else if (userContext.lastMessage === 'conflito_detectado' && (textoLower === 'não' || textoLower === 'nao' || textoLower === 'n')) {
            await sleep(3000);
            await message.reply('❌ Compromisso cancelado. Digite uma nova mensagem para agendar outro compromisso.');
            conversationContext.delete(userId);
        } else {
            await sleep(3000);
            await message.reply(
                '👋 Olá! Sou seu assistente de agenda.\n\n' +
                'Para agendar na agenda, envie ex: *agendar dentista hoje às 23h* ou simplesmente *lembrar de escovar os dentes às 23h* ou *jogo de futebol terça às 22h*.\n\n' +
                'O bot reconhece automaticamente e calcula datas como próxima terça.\n\n' +
                '• "ajuda" para tutorial completo\n' +
                '• "listar" para ver seus compromissos\n' +
                '• "stats" para ver estatísticas'
            );
        }
    } catch (err) {
        console.error('Erro geral no processamento de mensagem:', err);
        await sleep(3000);
        await message.reply('❌ Ocorreu um erro inesperado. Tente novamente ou digite "ajuda".');
    }
});

// Tratamento de erros
client.on('auth_failure', () => {
    console.error('Falha na autenticação');
});

client.on('disconnected', (reason) => {
    console.log('Cliente desconectado:', reason);
    setTimeout(() => {
        console.log('Tentando reconectar...');
        client.initialize();
    }, 5000);
});

// Inicia o cliente
client.initialize();

// Fecha recursos ao encerrar
process.on('SIGINT', async () => {
    console.log('\n🔴 Encerrando bot...');
   
    try {
        const stats = {
            tipo: 'sessao_encerrada',
            data: new Date().toISOString(),
            valor: 'shutdown_graceful'
        };
       
        await runPromise('INSERT INTO estatisticas (user_id, tipo, data, valor) VALUES (?, ?, ?, ?)',
            ['system', stats.tipo, stats.data, stats.valor]);
        db.close(() => {
            console.log('📊 Banco de dados fechado');
        });
        await client.destroy();
        console.log('✅ Bot encerrado com sucesso');
        process.exit(0);
    } catch (err) {
        console.error('Erro no shutdown:', err);
        process.exit(1);
    }
});

// Tratamento de exceções não capturadas
process.on('uncaughtException', (err) => {
    console.error('Erro não capturado:', err);
    const errorLog = `${new Date().toISOString()} - ${err.stack}\n`;
    fs.appendFile('error.log', errorLog).catch(console.error);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('Promise rejeitada não tratada:', reason);
    const errorLog = `${new Date().toISOString()} - Promise Rejection: ${reason}\n`;
    fs.appendFile('error.log', errorLog).catch(console.error);
});