/*
 * The installer code, as the owner sees it: a short note while the installer
 * is being written, and the finish page that leads with the code once it is.
 */

import CheckCircleSvg from '@fortawesome/fontawesome-free/svgs/solid/circle-check.svg';
import { clipboard } from 'electron';
import * as i18next from 'i18next';
import * as React from 'react';
import { encode } from 'uqr';

import { installerLink } from '../../../../shared/hexos-installer';
import type { ShownInstallerCode } from '../../models/installer-code';
import * as settings from '../../models/settings';
import { open as openExternal } from '../../os/open-external/services/open-external';
import { BaseButton } from '../../styled-components';
import { FlashAnother } from '../flash-another/flash-another';
import { Button, Flex, Txt, monospace } from '../ui';

const SOFT = '#b3b8bd';

const codeStyle = (fontSize: number): React.CSSProperties => ({
	fontFamily: `ui-monospace, Menlo, Consolas, ${monospace}`,
	fontSize,
	fontWeight: 600,
	letterSpacing: '0.06em',
	lineHeight: 1.2,
	color: '#fff',
	userSelect: 'text',
});

/** The link as a QR code, drawn here and never through a network service. */
const QrCode = ({ value, size }: { value: string; size: number }) => {
	const { data } = React.useMemo(
		() => encode(value, { ecc: 'M', border: 2 }),
		[value],
	);
	const path = data
		.map((row, y) =>
			row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')).join(''),
		)
		.join('');
	return (
		<svg
			width={size}
			height={size}
			viewBox={`0 0 ${data.length} ${data.length}`}
			shapeRendering="crispEdges"
			role="img"
			aria-label={i18next.t('hexos.installerScan')}
			style={{ borderRadius: 6 }}
		>
			<rect width="100%" height="100%" fill="#fff" />
			<path d={path} fill="#000" />
		</svg>
	);
};

/** Shown under the three steps while the installer is being written. */
export const InstallerCodeNote = ({ code }: ShownInstallerCode) => (
	<Flex flexDirection="column" alignItems="center" color={SOFT}>
		<Txt fontSize="14px">{i18next.t('hexos.installerCodeLabel')}</Txt>
		<Txt style={codeStyle(24)}>{code}</Txt>
		<Txt fontSize="12px" mt="4px">
			{i18next.t('hexos.installerCodeWriting')}
		</Txt>
	</Flex>
);

/** The finish page for an installer that was written with a code. */
export const InstallerCodeResult = ({
	code,
	deck,
	skip,
	flashAnother,
}: ShownInstallerCode & { skip: boolean; flashAnother: () => void }) => {
	const [copied, setCopied] = React.useState(false);
	const link = installerLink(deck, code);
	return (
		<Flex flexDirection="column" alignItems="center" mt="24px">
			<Flex alignItems="center" color={SOFT} mb="18px">
				<CheckCircleSvg width="16px" fill="#1ac135" />
				<Txt ml="8px" color="#fff">
					{i18next.t('flash.flashCompleted')}
				</Txt>
				{skip && <Txt ml="8px">{i18next.t('flash.skip')}</Txt>}
			</Flex>
			<Flex alignItems="center">
				<Flex flexDirection="column" width="476px" color={SOFT}>
					<Txt fontSize="14px">{i18next.t('hexos.installerCodeLabel')}</Txt>
					<Flex alignItems="center" mb="12px">
						<Txt style={codeStyle(38)}>{code}</Txt>
						<Button
							plain
							ml="18px"
							style={{ width: 'auto', height: 'auto', color: '#d9a1ff' }}
							onClick={() => {
								clipboard.writeText(code);
								setCopied(true);
							}}
						>
							{copied
								? i18next.t('hexos.installerCopied')
								: i18next.t('hexos.installerCopy')}
						</Button>
					</Flex>
					<Txt color="#fff">{i18next.t('hexos.installerNext')}</Txt>
					<Txt mt="6px">{i18next.t('hexos.installerProof')}</Txt>
					<Txt mt="6px">{i18next.t('hexos.installerPrivate')}</Txt>
				</Flex>
				<Flex flexDirection="column" alignItems="center" ml="28px">
					<QrCode value={link} size={148} />
					<Txt fontSize="12px" mt="6px" color={SOFT}>
						{i18next.t('hexos.installerScan')}
					</Txt>
				</Flex>
			</Flex>
			<Flex mt="26px">
				{settings.getSync('disableExternalLinks') ? (
					<FlashAnother onClick={flashAnother} />
				) : (
					<>
						<BaseButton primary onClick={() => openExternal(link)}>
							{i18next.t('hexos.installerOpen')}
						</BaseButton>
						<BaseButton plain ml="8px" onClick={flashAnother}>
							{i18next.t('flash.another')}
						</BaseButton>
					</>
				)}
			</Flex>
		</Flex>
	);
};
