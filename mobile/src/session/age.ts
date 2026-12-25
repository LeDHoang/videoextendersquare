import AsyncStorage from '@react-native-async-storage/async-storage';
import { getRequiredRegulatoryFeaturesAsync, requestAgeRangeAsync, requestAgeSignalsAccessAsync } from 'expo-age-range';
import { Platform } from 'react-native';

/** What the server stores. The birth date stays on the phone, apart from the one request that signs up. */
export type AgeBand = '13-15' | '16-17' | '18+';
export type Birth = { year: number; month: number };
type Age = 'under-13' | AgeBand;

const AGES: Age[] = ['under-13', '13-15', '16-17', '18+'];
const DAY = 24 * 60 * 60 * 1000;
const ASKED = 'echo.age.asked';
const REFUSED = 'echo.age.refused';

/**
 * How old the person is, as far as anyone says: null when nobody does.
 * - Without `birth`, at launch: what the app store says, asked once per installation.
 * - With `birth`, at sign-up: the store is asked again, and the lower of the two ages counts. Whoever is
 *   refused gets the same answer for a day, whatever they type.
 */
export async function checkAge(birth?: Birth): Promise<Age | null> {
  if (!birth) return (await AsyncStorage.getItem(ASKED).catch(() => null)) ? null : storeAge();
  const refused = Number(await AsyncStorage.getItem(REFUSED).catch(() => null));
  if (Date.now() - refused < DAY) return 'under-13';
  const [age] = [typedAge(birth), await storeAge()].filter((known) => known !== null).sort((a, b) => AGES.indexOf(a) - AGES.indexOf(b));
  if (age === 'under-13') await AsyncStorage.setItem(REFUSED, String(Date.now())).catch(() => {});
  return age;
}

/** The server counts the same way: in UTC, and a birthday only when its month is over, because the day is not asked. */
function typedAge({ year, month }: Birth): Age {
  const now = new Date();
  const years = now.getUTCFullYear() - year - (now.getUTCMonth() + 1 <= month ? 1 : 0);
  return AGES[[13, 16, 18].filter((limit) => years >= limit).length];
}

/** An error, an old system or a person who does not share it is no answer: then the typed age counts. */
async function storeAge(): Promise<Age | null> {
  let age: Age | null = null;
  try {
    age = await askStore();
  } catch (error) {
    if ((error as { code?: string }).code !== 'ERR_AGE_RANGE_USER_DECLINED') return null;
  }
  // Whoever answered is not asked again at launch, except a child: that answer can change.
  if (age !== 'under-13') await AsyncStorage.setItem(ASKED, '1').catch(() => {});
  return age;
}

async function askStore(): Promise<Age | null> {
  // The library answers "18" where the system has no such question. Each platform says first whether to ask.
  const ask =
    Platform.OS === 'ios'
      ? (await getRequiredRegulatoryFeaturesAsync())?.includes('declaredAgeRangeRequired')
      : Platform.OS === 'android' && (await requestAgeSignalsAccessAsync()) === 'SHARED';
  if (!ask) return null;
  const { lowerBound, upperBound } = await requestAgeRangeAsync({ threshold1: 13, threshold2: 16, threshold3: 18 });
  const limits = [13, 16, 18].filter((limit) => (lowerBound ?? 0) >= limit).length;
  // No lower limit and an upper one of 12 or 13, whichever way the system counts, is a child.
  return limits || (upperBound !== null && upperBound <= 13) ? AGES[limits] : null;
}
