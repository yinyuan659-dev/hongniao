import { useNavigate } from 'react-router-dom';
import { IcpFooter } from '../hn';
import { t } from '../i18n';

/** token 失效后的重新进入页 */
export function EnterPage() {
  const nav = useNavigate();
  return (
    <div className="app">
      <div className="page page-center">
        <div className="page-title" style={{ textAlign: 'center', fontSize: 30 }}>{t('app.name')}</div>
        <p className="hint">{t('enter.sessionExpired')}</p>
        {/* /start：和首页一样先认设备，认不出来时去注册页（那里能「刷脸找回」），不去介绍页 */}
        <button className="btn mt16" onClick={() => nav('/start', { replace: true })}>{t('enter.reenter')}</button>
        <p className="hint" style={{ marginTop: 10 }}>
          {t('enter.ageNotice')}
          <span style={{ color: 'var(--accent)', cursor: 'pointer' }} onClick={() => nav('/agreement/user')}>{t('register.userAgreement')}</span>
          {t('register.and')}
          <span style={{ color: 'var(--accent)', cursor: 'pointer' }} onClick={() => nav('/agreement/privacy')}>{t('register.privacyPolicy')}</span>
        </p>
        <div className="page-sp" />
        <IcpFooter />
      </div>
    </div>
  );
}
