import { useEffect, useState } from 'react';
import { View } from 'react-native';

import { Button, Kicker, Notice, Text } from '@/ui';
import { AuthFoot, AuthPage } from './AuthPage';
import { BotCheck, useBotCheck } from './BotCheck';
import { authText } from './form';

const WAIT_S = 30;

type CheckEmailProps = {
  title: string;
  email: string;
  /** What the link does. */
  body: string;
  /** "24 hours". */
  validFor: string;
  /** The form whose bot check a new email needs. */
  action: 'resend' | 'reset';
  /** Asks for another email. */
  send: (bot: { turnstile_token?: string }) => Promise<unknown>;
  onChangeEmail: () => void;
  /** Opens the link that a server without email hands out. */
  onOpenLink?: () => void;
};

/** An email is on its way. */
export function CheckEmail({ title, email, body, validFor, action, send, onChangeEmail, onOpenLink }: CheckEmailProps) {
  const [wait, setWait] = useState(WAIT_S);
  const [state, setState] = useState<{ sent?: boolean; busy?: boolean; error?: string }>({});
  const bot = useBotCheck(action, wait === 0);

  useEffect(() => {
    if (!wait) return undefined;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  const resend = async () => {
    setState({ busy: true });
    try {
      await send(bot.take());
      setState({ sent: true });
      setWait(WAIT_S);
    } catch (error) {
      setState({ error: authText(error) });
    }
  };

  return (
    <AuthPage title={title} lead="Check your email." body={body}>
      <View style={{ gap: 4 }}>
        <Kicker>Sent to</Kicker>
        <Text variant="bodyStrong" selectable>
          {email}
        </Text>
        <Text variant="small" color="ink3">
          The link works once, for {validFor}. Nothing there? Look in spam.
        </Text>
      </View>
      {onOpenLink ? (
        <Notice tone="warn" action={{ label: 'Open the link', onPress: onOpenLink }}>
          This is a test server. It sends no email.
        </Notice>
      ) : null}
      {state.sent ? <Notice tone="success">A new link is on its way. The older ones no longer work.</Notice> : null}
      {state.error ? <Notice tone="danger">{state.error}</Notice> : null}
      <BotCheck {...bot.widget} />
      <AuthFoot>
        <Button label={wait ? `Send again in ${wait} s` : 'Send again'} disabled={wait > 0} loading={state.busy} onPress={resend} />
        <Button label="Use another email" variant="quiet" onPress={onChangeEmail} />
      </AuthFoot>
    </AuthPage>
  );
}
