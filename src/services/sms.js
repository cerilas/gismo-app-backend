const pool = require('../db/pool');

const DEFAULT_SMS_SETTINGS = {
  netgsm_usercode: process.env.NETGSM_USERCODE || '8503044989',
  netgsm_password: process.env.NETGSM_PASSWORD || 'Dnz.24232423',
  netgsm_header: process.env.NETGSM_HEADER || 'CERILAS AS',
  is_active: true,
};

function normalizeTurkishPhone(rawPhone) {
  if (!rawPhone || typeof rawPhone !== 'string') return null;
  let digits = rawPhone.replace(/\D/g, '');
  if (digits.startsWith('0090') && digits.length === 14) {
    digits = digits.slice(4);
  } else if (digits.startsWith('90') && digits.length === 12) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0') && digits.length === 11) {
    digits = digits.slice(1);
  }
  if (digits.length === 10 && digits.startsWith('5')) {
    return digits;
  }
  return null;
}

async function getSmsSettings() {
  try {
    const res = await pool.query('SELECT * FROM sms_settings LIMIT 1');
    if (res.rows.length > 0) {
      return res.rows[0];
    }
  } catch (err) {
    console.warn('[SMS] sms_settings table read warning:', err.message);
  }
  return DEFAULT_SMS_SETTINGS;
}

async function sendNetgsmSms(rawPhone, message, { preferOtp = false } = {}) {
  const digits10 = normalizeTurkishPhone(rawPhone);
  if (!digits10) {
    return { smsSent: false, error: 'Geçerli bir Türk cep telefonu numarası değil.' };
  }
  const cleanMessage = String(message || '').trim();
  if (!cleanMessage) {
    return { smsSent: false, error: 'SMS metni boş.' };
  }

  const settings = await getSmsSettings();
  if (!settings.is_active || !settings.netgsm_usercode || !settings.netgsm_password) {
    return { smsSent: false, error: 'SMS ayarları aktif değil.' };
  }

  const authString = Buffer.from(
    `${settings.netgsm_usercode}:${settings.netgsm_password}`
  ).toString('base64');
  const msgheader = settings.netgsm_header || 'CERILAS AS';

  try {
    let otpData = null;
    if (preferOtp) {
      const otpRes = await fetch('https://api.netgsm.com.tr/sms/rest/v2/otp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${authString}`,
        },
        body: JSON.stringify({
          msgheader,
          msg: cleanMessage,
          no: digits10,
        }),
      });
      otpData = await otpRes.json().catch(() => ({}));
      console.log('[Cerilas SMS OTP] Response:', otpData);
      if (otpData && otpData.code === '00') {
        return { smsSent: true, header: msgheader, providerResponse: otpData };
      }
    }

    const sendRes = await fetch('https://api.netgsm.com.tr/sms/rest/v2/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${authString}`,
      },
      body: JSON.stringify({
        msgheader,
        messages: [{ msg: cleanMessage, no: digits10 }],
        encoding: 'TR',
        iysfilter: '0',
      }),
    });
    const sendData = await sendRes.json().catch(() => ({}));
    console.log('[Cerilas SMS Send] Response:', sendData);

    if (sendData && sendData.code === '00') {
      return { smsSent: true, header: msgheader, providerResponse: sendData };
    }

    return {
      smsSent: false,
      error:
        otpData?.description ||
        sendData.description ||
        `SMS gönderim hatası (${otpData?.code || sendData.code || 'unknown'})`,
    };
  } catch (err) {
    console.error('[Cerilas SMS Error]:', err.message);
    return { smsSent: false, error: err.message };
  }
}

module.exports = {
  normalizeTurkishPhone,
  getSmsSettings,
  sendNetgsmSms,
};
