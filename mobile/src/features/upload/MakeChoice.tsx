import { router } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import type { ApiError } from '@/api/client';
import { Icon, type IconName } from '@/icons';
import { useTheme } from '@/theme';
import { Button, ConfirmDialog, Kicker, Notice, ProgressBar, Switch, Text, haptic, useToast } from '@/ui';

import { ChoiceRow } from './ChoiceRow';
import { agree, hasAgreed, useBalance, useQuote } from './credits';
import { fitChoice, hasShape, makeProblem, partLengths, longestPart, SHAPES } from './extend';
import { PartBar } from './PartBar';
import { queue } from './queue';
import type { Choice, Render, Shape, StageResult, UploadPost, Way } from './types';
import { useUploads } from './UploadQueue';

const WAYS: Record<Way, { name: string; hint: string; icon: IconName }> = {
  original: { name: 'Original', hint: 'Posted as it is', icon: 'check' },
  extend: { name: 'Extend', hint: 'AI fills it out to 1:1, 16:9 or 9:16', icon: 'square' },
  extendPlus: { name: 'Extend+ 4K 180°', hint: 'AI builds a 4K 180° video around it', icon: 'dome' },
};
const SHAPE_NAMES: Record<Shape, string> = { '1:1': 'Square', '16:9': 'Wide', '9:16': 'Tall' };
const TITLE_WIDTH = 60;

type MakeChoiceProps = {
  post: UploadPost;
  result: StageResult;
  offer: { extendPlus: boolean; models: unknown };
  choice: Choice;
  onChange: (choice: Choice) => void;
  /** The part of the video under the finger, for the picture above. */
  onMove: (start: number) => void;
};

/** How the post is made: the file as it is, or an AI version that costs credits. */
export function MakeChoice({ post, result, offer, choice, onChange, onMove }: MakeChoiceProps) {
  const isVideo = post.files[0].kind === 'video';
  const ways: Way[] = ['original', 'extend', ...(isVideo && offer.extendPlus ? (['extendPlus'] as const) : [])];
  const failed = post.render?.phase === 'failed' ? post.render : null;

  function pick(way: Way) {
    if (way === 'original' && post.render) void queue.original(post.key);
    onChange(fitChoice({ ...choice, way }, result, offer.models));
  }

  return (
    <View style={{ gap: 14 }}>
      <Kicker>How it is made</Kicker>
      <Ways ways={ways} value={choice.way} onPick={pick} />
      {failed && choice.way !== 'original' ? <Notice tone="danger">{failed.problem!}</Notice> : null}
      {choice.way === 'original' ? null : <Settings post={post} result={result} offer={offer} choice={choice} onChange={onChange} onMove={onMove} />}
    </View>
  );
}

function Ways({ ways, value, onPick }: { ways: Way[]; value: Way; onPick: (way: Way) => void }) {
  const { color, radius } = useTheme();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="How it is made" style={{ borderWidth: 1, borderColor: color.ruleStrong, borderRadius: radius.sm, overflow: 'hidden' }}>
      {ways.map((way, index) => {
        const { name, hint, icon } = WAYS[way];
        const on = way === value;
        return (
          <Pressable
            key={way}
            accessibilityRole="radio"
            accessibilityLabel={`${name}. ${hint}`}
            accessibilityState={{ checked: on }}
            onPress={() => onPick(way)}
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: 14,
              minHeight: 60,
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderTopWidth: index ? 1 : 0,
              borderColor: color.ruleStrong,
              backgroundColor: on ? color.ink : pressed ? color.pressed : 'transparent',
            })}>
            <Icon name={icon} size={24} color={on ? 'bg' : 'ink'} accent={on ? 'bg' : 'accent'} />
            <View style={{ flex: 1 }}>
              <Text variant="label" color={on ? 'bg' : 'ink'}>
                {name}
              </Text>
              <Text variant="small" color={on ? 'bg' : 'ink2'}>
                {hint}
              </Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

function Settings({ post, result, offer, choice, onChange, onMove }: MakeChoiceProps) {
  const { duration = 0 } = result;
  const isPlus = choice.way === 'extendPlus';
  const lengths = duration ? partLengths(longestPart(result, choice.way, offer.models)) : [];
  const change = (next: Partial<Choice>) => onChange(fitChoice({ ...choice, ...next }, result, offer.models));
  return (
    <View style={{ gap: 14 }}>
      {isPlus ? null : (
        <ChoiceRow
          title="Shape"
          titleWidth={TITLE_WIDTH}
          options={SHAPES.map((shape) => ({ key: shape, label: shape, name: `${SHAPE_NAMES[shape]}, ${shape}${hasShape(result, shape) ? ', its shape now' : ''}` }))}
          value={choice.shape}
          onPick={(shape) => change({ shape })}
          isOff={(shape) => hasShape(result, shape)}
        />
      )}
      {lengths.length > 1 ? (
        <ChoiceRow
          title="Length"
          titleWidth={TITLE_WIDTH}
          options={lengths.map((seconds) => ({ key: String(seconds), label: `${Math.round(seconds)} s`, name: `${Math.round(seconds)} seconds` }))}
          value={String(choice.seconds)}
          onPick={(seconds) => change({ seconds: Number(seconds) })}
        />
      ) : null}
      {choice.seconds < duration ? <PartBar duration={duration} start={choice.start} seconds={choice.seconds} onMove={onMove} onChange={(start) => change({ start })} /> : null}
      {isPlus ? null : (
        <Switch label="More detail" hint="AI raises the resolution too. It costs more credits." value={choice.sharper} onChange={(sharper) => change({ sharper })} style={{ marginHorizontal: -16 }} />
      )}
      <Price post={post} result={result} choice={choice} />
    </View>
  );
}

/** What it costs, what the person has, and the one button that spends it. */
function Price({ post, result, choice }: { post: UploadPost; result: StageResult; choice: Choice }) {
  const { account } = useUploads();
  const { data: quote, error, isFetching } = useQuote(post, result, choice);
  const balance = useBalance();
  const [asking, setAsking] = useState(false);
  const isPlus = choice.way === 'extendPlus';
  const tooLittle = quote !== undefined && balance !== null && balance < quote.credits;
  const thing = post.files[0].kind === 'video' ? 'video' : 'photo';

  const make = () => {
    // Not `quote!`: the React compiler then reads `quote.quote_id` while the price is still loading.
    if (!quote) return;
    haptic('success');
    void queue.make(post.key, choice, quote.quote_id);
  };
  return (
    <View style={{ gap: 10 }}>
      <View accessible accessibilityLiveRegion="polite" style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
        <Text variant="bodyStrong">{quote ? `Costs ${quote.credits} credits` : error ? 'No price' : 'Getting the price'}</Text>
        <Text color="ink2">{balance === null ? '' : `You have ${balance}`}</Text>
      </View>
      {error && !quote ? <Notice tone="danger">{makeProblem(error)}</Notice> : null}
      {tooLittle ? (
        <Notice tone="warn">{`You do not have enough credits for this.${partHint(result, choice)}`}</Notice>
      ) : null}
      <Button
        label={quote ? `${isPlus ? 'Make it 4K 180°' : `Extend to ${choice.shape}`} for ${quote.credits} credits` : isPlus ? 'Make it 4K 180°' : `Extend to ${choice.shape}`}
        size="lg"
        icon={WAYS[choice.way].icon}
        loading={isFetching}
        disabled={!quote || balance === null || tooLittle}
        onPress={async () => (isPlus || (await hasAgreed(account!)) ? make() : setAsking(true))}
      />
      <Text variant="small" color="ink3">
        {isPlus ? 'It takes about 10 minutes once it starts. You see the result before you post it.' : `Your ${thing} goes to fal.ai, an outside AI service, to make the result. You see it before you post it.`}
      </Text>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        title="Send it to fal.ai?"
        body={`To extend it, ECHO sends this ${thing} to fal.ai, an outside AI service, and to the AI models that run there. ECHO asks this once.`}
        confirmLabel="Send and extend"
        onConfirm={async () => {
          await agree(account!);
          setAsking(false);
          make();
        }}>
        <Button
          label="Read the Privacy Policy"
          variant="quiet"
          size="sm"
          style={{ alignSelf: 'flex-start' }}
          onPress={() => {
            setAsking(false);
            router.push('/privacy');
          }}
        />
      </ConfirmDialog>
    </View>
  );
}

const partHint = ({ duration = 0 }: StageResult, { seconds, sharper }: Choice) => (duration && seconds > 5 ? ' A shorter part costs less.' : sharper ? ' It costs less without more detail.' : '');

/** The AI version while it is made, and once it is there. */
export function RenderState({ post, render }: { post: UploadPost; render: Render }) {
  const toast = useToast();
  const [stopping, setStopping] = useState(false);
  const [dropping, setDropping] = useState(false);
  const { name } = WAYS[render.choice.way];
  if (render.phase === 'ready') {
    return (
      <View style={{ gap: 12 }}>
        <Notice tone="success">{render.choice.way === 'extendPlus' ? 'Your 4K 180° video is ready. People can look around in it.' : `Extended to ${render.choice.shape}. This is what gets posted.`}</Notice>
        <Button label="Go back to the original" size="sm" icon="redo" style={{ alignSelf: 'flex-start' }} onPress={() => setDropping(true)} />
        <ConfirmDialog
          open={dropping}
          onClose={() => setDropping(false)}
          title="Go back to the original?"
          body="The AI version leaves this post. The credits it cost do not come back."
          confirmLabel="Use the original"
          cancelLabel="Keep the AI version"
          destructive
          onConfirm={() => queue.original(post.key)}
        />
      </View>
    );
  }
  return (
    <View style={{ gap: 10 }}>
      <Kicker>{name}</Kicker>
      <ProgressBar value={render.share ?? 0} label={render.text} />
      <Text accessibilityLiveRegion="polite">{render.text}</Text>
      <Text variant="small" color="ink2">
        This goes on without you: you can close ECHO and come back. Write the title while you wait.
      </Text>
      {render.phase === 'working' ? (
        <Button
          label="Stop"
          size="sm"
          icon="close"
          loading={stopping}
          style={{ alignSelf: 'flex-start' }}
          onPress={async () => {
            setStopping(true);
            try {
              await queue.cancelRender(post.key);
              toast('It stops in a moment. Credits for what was not made come back.');
            } catch (error) {
              setStopping(false);
              toast((error as ApiError).status === 409 ? 'It is nearly done and cannot be stopped any more.' : 'It could not be stopped. Try again.');
            }
          }}
        />
      ) : null}
    </View>
  );
}
