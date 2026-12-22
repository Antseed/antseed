import type {CSSProperties, JSX, ReactNode} from 'react';
import {Actions, Button, DuoHead, Heading, Sub, type Title} from '../../../components';
import {EyebrowLink} from '../../../parts/EyebrowLink';
import {FeatureList, type Feature} from '../../../parts/FeatureList';
import styles from './ProductCopy.module.css';

export type ProductLink = {label: string; href: string};

type Props = {
  eyebrow: ProductLink;
  titleId: string;
  title: Title;
  sub: string;
  /** Where the sub line breaks on wide screens. */
  subWidth: number;
  features: readonly Feature[];
  secondary: ProductLink;
  /** A line under the two buttons, such as Antseed Desktop's link to every build; it takes a row of its own (flex-basis 100%). */
  note?: ReactNode;
} & (
  | {primary: ProductLink; primaryAction?: never}
  /** A primary button of its own, such as Antseed Desktop's download (DownloadButton), given the column's `primaryClassName`. */
  | {primary?: never; primaryAction: (primaryClassName: string) => ReactNode}
);

/** A product's text column: eyebrow link, two-line title, sub line, features and its two buttons (on a phone, Learn more only). */
export function ProductCopy({eyebrow, titleId, title, sub, subWidth, features, primary, primaryAction, secondary, note}: Props): JSX.Element {
  return (
    <>
      <EyebrowLink to={eyebrow.href}>{eyebrow.label}</EyebrowLink>
      <div data-rv="">
        <DuoHead>
          <Heading as="h2" id={titleId} title={title} secondLine="break" strong />
          <Sub style={{'--sub-max': `${subWidth}px`} as CSSProperties}>{sub}</Sub>
        </DuoHead>
      </div>
      <FeatureList items={features} />
      <Actions fill reveal className={styles.actions}>
        {primary ? <Button href={primary.href} className={styles.primary}>{primary.label}</Button> : primaryAction(styles.primary)}
        <Button href={secondary.href} variant="ghost">{secondary.label}</Button>
        {note}
      </Actions>
    </>
  );
}
