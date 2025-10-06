const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const DB_PATH = path.join(__dirname, 'agenda.db');
const USER_ID = '553399992598@c.us'; // Número do usuário
const PAST_TRIAL_END = '2025-10-03T00:00:00.000Z'; // Data no passado (03/10/2025)

const db = new sqlite3.Database(DB_PATH);

db.serialize(() => {
    // Simula expiração: Define status bloqueado e trial_end no passado
    db.run(
        'UPDATE usuarios SET subscription_status = ?, trial_end = ? WHERE user_id = ?',
        ['bloqueado', PAST_TRIAL_END, USER_ID],
        function (err) {
            if (err) {
                console.error('❌ Erro ao simular vencido:', err.message);
            } else {
                console.log(`✅ Simulação de vencido ativada!`);
                console.log(`- Usuário: ${USER_ID}`);
                console.log(`- Novo status: bloqueado`);
                console.log(`- Novo trial_end: ${PAST_TRIAL_END}`);
                console.log(`- Linhas afetadas: ${this.changes}`);
            }

            // Verifica o resultado
            db.get('SELECT * FROM usuarios WHERE user_id = ?', [USER_ID], (err, row) => {
                if (err) {
                    console.error('❌ Erro ao verificar:', err.message);
                } else if (row) {
                    console.log('\n📊 Dados simulados do usuário:');
                    console.log(`- user_id: ${row.user_id}`);
                    console.log(`- subscription_status: ${row.subscription_status}`);
                    console.log(`- trial_start: ${row.trial_start}`);
                    console.log(`- trial_end: ${row.trial_end}`);
                    console.log(`- subscription_end: ${row.subscription_end}`);
                    console.log(`- created_at: ${row.created_at}`);
                } else {
                    console.log('⚠️ Usuário não encontrado! Crie um novo primeiro.');
                }

                db.close();
                process.exit(0);
            });
        }
    );
});

// Tratamento de erros
process.on('SIGINT', () => {
    db.close();
    process.exit(0);
});