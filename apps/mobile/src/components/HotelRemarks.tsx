import React from 'react';
import { View } from 'react-native';
import { useLanguage } from '../i18n';
import { colors, radius, space } from '../theme';
import { Icon, Row, Txt } from './Primitives';

/**
 * The hotel's own remarks, as the supplier sends them (HyperGuest rates). HyperGuest asks that they are
 * shown before and after booking, so they appear in the room terms, at checkout and in the confirmation.
 */
export default function HotelRemarks({ remarks, testID = 'hotel-remarks' }: { remarks?: readonly string[]; testID?: string }) {
  const { rtl } = useLanguage();
  const items = (remarks || []).map(text => text.trim()).filter(Boolean);
  if (!items.length) return null;
  return <View testID={testID} style={{ gap: space.xs, padding: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border }}>
    <Row style={{ gap: space.xs }}><Icon name="info" size={15} color={colors.violetInk}/>
      <Txt kind="label" tone="primary">{rtl ? 'ملاحظات الفندق' : 'Hotel remarks'}</Txt></Row>
    {items.map((text, index) => <Txt key={index} kind="small" style={{ writingDirection: 'auto' }}>{'• '}{text}</Txt>)}
  </View>;
}
