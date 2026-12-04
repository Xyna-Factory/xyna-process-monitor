/*
 * - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -
 * Copyright 2023 Xyna GmbH, Germany
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 * - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -
 */
import { ChangeDetectorRef, Component, computed, inject, Injectable, OnDestroy, signal, ViewChild } from '@angular/core';

import { ApiService, RuntimeContext } from '@zeta/api';
import { I18nService, LocaleService, XcI18nContextDirective, XcI18nTranslateDirective } from '@zeta/i18n';
import { XcAutocompleteDataWrapper, XcButtonComponent, XcDialogService, XcFormAutocompleteComponent, XcIconButtonComponent, XcPanelComponent, XcTabComponent, XcTooltipDirective } from '@zeta/xc';

import ElkConstructor from 'elkjs';

import { CalculateSegmentLineData, CalculateStraightLineData, EFConnectableSide, EFConnectionBehavior, EFConnectionType, EFMarkerType, F_CONNECTION_BUILDERS, FCanvasComponent, FFlowComponent, FFlowModule, FSelectionChangeEvent, IFConnectionBuilder, IFConnectionBuilderRequest, IFConnectionBuilderResponse, IPoint } from '@foblex/flow';
import { DocumentService } from '../document.service';
import { XoIntentEntry } from '../intent-overview/xo/intent-entry.model';
import { getIntentRuntimeContext, getIntentTitle } from '../intent/intent';
import { XoOrderOverviewEntry } from '../xo/order-overview-entry.model';
import { intentDetailsTranslations_deDE } from './locale/intent-details-translations.de-DE';
import { intentDetailsTranslations_enUS } from './locale/intent-details-translations.en-US';
import { XoGraph } from './xo/graph.model';
import { XoIntentDetails } from './xo/intent-details.model';


interface Node {
    id: string;
    label: string;
    orderId: string;
    orderStatus: string;
    tooltip: string;
    backgroundColor: string;
    borderColor: string;
    stateColor: string;
    stateLabel: string;
    position: { x: number; y: number };
    selected: boolean;
}

interface Edge {
    id: string;
    label: string;
    source: string;
    target: string;
    undirected: boolean;
    markerSource: boolean;
    markerTarget: boolean;
    color: string;
}

enum GraphType {
    EXECUTION_GRAPH = 'execution',
    INTENT_GRAPH = 'intent',
    STATE_DIAGRAM_GRAPH = 'state_diagram'
}

const WF_GET_INTENT_DETAILS = 'xmcp.processmonitor.intent.GetIntentDetails';

const REFRESH_INTERVAL = 5000;
const INITIAL_SCALE = 1.25;

const NODE_BASE_WIDTH = 60;
const NODE_BASE_HEIGHT = 30;
const NODE_SPACING_HORIZONTAL = 90;
const NODE_SPACING_VERTICAL = 60;
const COMPONENT_SPACING_HORIZONTAL = NODE_SPACING_HORIZONTAL / 2;
const COMPONENT_SPACING_VERTICAL = NODE_SPACING_VERTICAL / 2;

const EDGE_LABEL_POSITION = 0.5;
const CONNECTION_OFFSET = 24;

const BIDIRECTIONAL_CONNECTION_TYPE = 'bidirectional';
const BIDIRECTIONAL_CONNECTION_OFFSET_RATIO = 0.10;
const BIDIRECTIONAL_LABEL_OFFSET_RATIO = 0.10;

const LOOP_CONNECTION_TYPE = 'loop';
const LOOP_CORNER_RATIO = 0.15;


@Injectable()
class BidirectionalConnectionBuilder implements IFConnectionBuilder {

    readonly straight = new CalculateStraightLineData();
    readonly nodeSize = { width: 0, height: 0 };

    private distanceToBorder(direction: IPoint, halfWidth: number, halfHeight: number, from: IPoint = { x: 0, y: 0 }): number {
        const distanceX = direction.x ? (Math.sign(direction.x) * halfWidth - from.x) / direction.x : Infinity;
        const distanceY = direction.y ? (Math.sign(direction.y) * halfHeight - from.y) / direction.y : Infinity;
        return Math.min(distanceX, distanceY);
    }

    handle(request: IFConnectionBuilderRequest): IFConnectionBuilderResponse {
        const { source, target } = request;
        const dx = target.x - source.x;
        const dy = target.y - source.y;
        const length = Math.hypot(dx, dy);
        const halfWidth = this.nodeSize.width / 2;
        const halfHeight = this.nodeSize.height / 2;
        if (!length || !halfWidth || !halfHeight) {
            return this.straight.handle(request);
        }
        const direction = { x: dx / length, y: dy / length };
        const normal = { x: -direction.y, y: direction.x };

        // keep the shifted line well inside the nodes, e.g. for horizontal connections between flat nodes
        const offset = Math.min(request.offset, this.distanceToBorder(normal, halfWidth, halfHeight) / 2);
        const shift = { x: normal.x * offset, y: normal.y * offset };

        const centerDistance = this.distanceToBorder(direction, halfWidth, halfHeight);
        const sourceCenter = { x: source.x - direction.x * centerDistance, y: source.y - direction.y * centerDistance };
        const targetCenter = { x: target.x + direction.x * centerDistance, y: target.y + direction.y * centerDistance };

        const sourceDistance = this.distanceToBorder(direction, halfWidth, halfHeight, shift);
        const targetDistance = this.distanceToBorder({ x: -direction.x, y: -direction.y }, halfWidth, halfHeight, shift);

        return this.straight.handle({
            ...request,
            source: {
                x: sourceCenter.x + shift.x + direction.x * sourceDistance,
                y: sourceCenter.y + shift.y + direction.y * sourceDistance
            },
            target: {
                x: targetCenter.x + shift.x - direction.x * targetDistance,
                y: targetCenter.y + shift.y - direction.y * targetDistance
            }
        });
    }
}


@Injectable()
class LoopConnectionBuilder implements IFConnectionBuilder {

    readonly segment = new CalculateSegmentLineData();

    private isHorizontalSide(side: EFConnectableSide): boolean {
        return side === EFConnectableSide.TOP || side === EFConnectableSide.BOTTOM;
    }

    private isVerticalSide(side: EFConnectableSide): boolean {
        return side === EFConnectableSide.LEFT || side === EFConnectableSide.RIGHT;
    }

    private moveTowardsCorner(point: IPoint, cornerX: number): IPoint {
        const halfWidth = point.x - cornerX;
        return { x: cornerX + halfWidth * 2 * LOOP_CORNER_RATIO, y: point.y };
    }

    handle(request: IFConnectionBuilderRequest): IFConnectionBuilderResponse {
        const { source, target, sourceSide, targetSide } = request;

        if (this.isHorizontalSide(sourceSide) && this.isVerticalSide(targetSide)) {
            return this.segment.handle({ ...request, source: this.moveTowardsCorner(source, target.x) });
        }
        if (this.isVerticalSide(sourceSide) && this.isHorizontalSide(targetSide)) {
            return this.segment.handle({ ...request, target: this.moveTowardsCorner(target, source.x) });
        }
        return this.segment.handle(request);
    }
}


@Component({
    selector: 'xfm-mon-intent-instance-details',
    templateUrl: './intent-details.component.html',
    styleUrls: ['./intent-details.component.scss'],
    imports: [FFlowModule, XcButtonComponent, XcIconButtonComponent, XcFormAutocompleteComponent, XcPanelComponent, XcTooltipDirective, XcI18nContextDirective, XcI18nTranslateDirective],
    providers: [
        BidirectionalConnectionBuilder,
        LoopConnectionBuilder,
        {
            provide: F_CONNECTION_BUILDERS,
            useFactory: (bidirectionalBuilder: BidirectionalConnectionBuilder, selfLoopBuilder: LoopConnectionBuilder) => ({
                [BIDIRECTIONAL_CONNECTION_TYPE]: bidirectionalBuilder,
                [LOOP_CONNECTION_TYPE]: selfLoopBuilder
            }),
            deps: [BidirectionalConnectionBuilder, LoopConnectionBuilder]
        }
    ]
})
export class IntentDetailsComponent extends XcTabComponent<void, XoIntentEntry> implements OnDestroy {

    private readonly i18nService = inject(I18nService);
    private readonly apiService = inject(ApiService);
    private readonly dialogService = inject(XcDialogService);
    private readonly documentService = inject(DocumentService);
    private readonly cdr = inject(ChangeDetectorRef);
    private readonly bidirectionalConnectionBuilder = inject(BidirectionalConnectionBuilder);

    private readonly elk = new ElkConstructor();
    readonly eMarkerType = EFMarkerType;
    readonly graphVisible = signal(true);
    readonly intentId = signal('');

    outputSide: EFConnectableSide = EFConnectableSide.BOTTOM;
    inputSide: EFConnectableSide = EFConnectableSide.TOP;
    loopOutputSide: EFConnectableSide = EFConnectableSide.LEFT;
    loopInputSide: EFConnectableSide = EFConnectableSide.TOP;

    @ViewChild(FFlowComponent, { static: true })
    fFlow!: FFlowComponent;

    @ViewChild(FCanvasComponent, { static: true })
    fCanvas!: FCanvasComponent;

    initialUpdate = false;
    intentDetails: XoIntentDetails | undefined;

    graph: XoGraph | undefined;
    nodes: Node[] = [];
    edges: Edge[] = [];
    bidirectionalEdgeIds = new Set<string>();
    loopNodeIds = new Set<string>();

    maxLabelLength = 0;
    runtimeContext = RuntimeContext.undefined;

    graphType = GraphType.EXECUTION_GRAPH;
    graphTypeDataWrapper = new XcAutocompleteDataWrapper(
        () => this.graphType,
        (value: GraphType) => {
            this.graphType = value;
            this.initialUpdate = true;
            this.update(true);
        },
        [
            { name: signal('Execution Graph'), value: GraphType.EXECUTION_GRAPH },
            { name: signal('Intent Graph'), value: GraphType.INTENT_GRAPH },
            { name: signal('State Diagram'), value: GraphType.STATE_DIAGRAM_GRAPH }
        ]
    );

    private timeout: ReturnType<typeof setTimeout> | undefined;
    private active = true;


    constructor() {
        super();

        if (this.tabBarItem) {
            this.tabBarItem.afterActivate = () => this.setActive(true);
            this.tabBarItem.afterDeactivate = () => this.setActive(false);

            this.intentId.set(this.injectedData.id);
            this.tabBarItem.name = computed(() => getIntentTitle(this.i18nService, this.intentId()));
        }

        this.i18nService.setTranslations(LocaleService.EN_US, intentDetailsTranslations_enUS);
        this.i18nService.setTranslations(LocaleService.DE_DE, intentDetailsTranslations_deDE);

        getIntentRuntimeContext(this.apiService).subscribe(rtc => {
            this.runtimeContext = rtc;
            this.refresh(true);
        });
    }

    ngOnDestroy(): void {
        this.setActive(false);
    }

    private setActive(active: boolean): void {
        if (this.active === active) {
            return;
        }
        this.active = active;
        clearTimeout(this.timeout);
        this.timeout = undefined;
        if (active) {
            this.refresh();
        }
    }

    replace(intentId: string) {
        this.injectedData.id = intentId;
        this.initialUpdate = true;
        this.intentId.set(intentId);
        this.refresh(true);
    }

    refresh(forceLayout = false) {
        if (!this.runtimeContext.uniqueKey) {
            console.error('RuntimeContext is undefined. Cannot refresh intent details.');
            return;
        }
        const requestedIntentId = this.injectedData.id;
        this.apiService.startOrder(
            this.runtimeContext,
            WF_GET_INTENT_DETAILS,
            this.injectedData,
            XoIntentDetails
        ).subscribe(result => {
            // dismiss result, if intent was replaced while request was in flight
            if (requestedIntentId !== this.injectedData.id) {
                return;
            }
            // handle result
            if (result && !result.errorMessage) {
                this.initialUpdate = this.initialUpdate || !this.intentDetails;
                this.intentDetails = result.output?.[0] as XoIntentDetails;

                this.update(forceLayout);
                if (this.active && (this.intentDetails.finished === '' || this.intentDetails.finished === 'false')) {
                    clearTimeout(this.timeout);
                    this.timeout = setTimeout(() => this.refresh(), REFRESH_INTERVAL);
                }
            } else {
                this.dialogService.error(result.errorMessage ?? 'Unknown error');
            }
        });
    }

    relayout(): void {
        this.update(true);
    }

    recenter(): void {
        this.graphVisible.set(false);
        this.fCanvas.resetScaleAndCenter(false);
        setTimeout(() => {
            const center = {
                x: this.fFlow.hostElement.clientWidth / 2,
                y: this.fFlow.hostElement.clientHeight / 2
            };
            this.fCanvas.setScale(INITIAL_SCALE, center);
            this.fCanvas.redraw();
            this.graphVisible.set(true);
        });
    }

    private update(forceLayout: boolean): void {
        if (this.intentDetails) {
            let graph: XoGraph;
            switch (this.graphType) {
                case GraphType.EXECUTION_GRAPH:
                    graph = this.intentDetails.executionGraph;
                    break;
                case GraphType.INTENT_GRAPH:
                    graph = this.intentDetails.intentGraph;
                    break;
                case GraphType.STATE_DIAGRAM_GRAPH:
                    graph = this.intentDetails.stateDiagramGraph;
                    break;
                default:
                    console.error('Unknown graph type:', this.graphType);
                    return;
            }
            const nodes = graph.nodes.data.map(node => ({
                id: node.id,
                label: node.label,
                orderId: node.orderId,
                orderStatus: node.orderStatus,
                tooltip: node.orderId ? `${node.orderId} (${node.orderStatus})` : '',
                backgroundColor: node.style.backgroundColor,
                borderColor: node.style.borderColor,
                stateColor: node.style.stateColor,
                stateLabel: node.state,
                position: {
                    x: 0,
                    y: 0
                },
                selected: false
            }));
            const edges = graph.edges.data.map(edge => ({
                id: edge.from + '-' + edge.to,
                label: edge.label,
                source: edge.from,
                target: edge.to,
                undirected: edge.undirected,
                markerSource: edge.style.startMarker.toLowerCase() === 'arrow',
                markerTarget: edge.style.endMarker.toLowerCase() === 'arrow',
                color: edge.style.lineColor
            }));
            if (forceLayout) {
                this.layout(graph, nodes, edges);
            } else {
                // restore previous positions
                const positions = new Map(this.nodes.map(node => [node.id, node.position]));
                this.applyLayout(graph, nodes.map(node => ({ ...node, position: positions.get(node.id) ?? node.position })), edges);
            }
        }
    }

    private layout(graph: XoGraph, nodes: Node[], edges: Edge[]) {
        const nodeWidth = this.calculateNodeWidth(this.getMaxLabelLength(nodes));
        const nodeHeight = this.getNodeHeight();
        const horizontalLayers = graph.layout === 'LR' || graph.layout === 'RL';
        const spacingInLayer = horizontalLayers ? NODE_SPACING_VERTICAL : NODE_SPACING_HORIZONTAL;
        const spacingBetweenLayers = horizontalLayers ? NODE_SPACING_HORIZONTAL : NODE_SPACING_VERTICAL;

        let algorithm: any = {};
        if (this.graphType === GraphType.INTENT_GRAPH || this.graphType === GraphType.EXECUTION_GRAPH) {
            algorithm = {
                'elk.algorithm': 'elk.layered',
                'elk.layered.nodePlacement.strategy': 'SIMPLE',
                'elk.layered.spacing.nodeNodeBetweenLayers': String(spacingBetweenLayers)
            };
        } else if (this.graphType === GraphType.STATE_DIAGRAM_GRAPH) {
            algorithm = {
                'elk.algorithm': 'elk.mrtree'
            };
        }

        const elkGraph = {
            id: graph.id,
            layoutOptions: {
                ...algorithm,
                'elk.spacing.nodeNode': String(spacingInLayer),
                'elk.spacing.componentComponent': String(Math.max(COMPONENT_SPACING_HORIZONTAL, COMPONENT_SPACING_VERTICAL)),
                'elk.spacing.edgeNode': '0',
                'elk.spacing.edgeEdge': '0',
                'elk.direction': {
                    'TB': 'DOWN',
                    'BT': 'UP',
                    'LR': 'RIGHT',
                    'RL': 'LEFT'
                }[graph.layout] || 'DOWN'
            },
            children: nodes.map(node => ({
                id: node.id,
                width: nodeWidth,
                height: nodeHeight
            })),
            edges: edges.filter(edge => !edge.undirected && !this.isLoop(edge)).map(edge => ({
                id: edge.id,
                sources: [edge.source],
                targets: [edge.target]
            }))
        };

        this.elk.layout(elkGraph).then(layout => {
            this.graphVisible.set(false);
            this.nodes = [];
            this.edges = [];
            this.cdr.detectChanges();
            this.fFlow.reset();
            this.applyLayout(
                graph,
                nodes.map(node => {
                    const graphNode = layout.children?.find(n => n.id === node.id);
                    return {
                        ...node,
                        position: {
                            x: graphNode?.x ?? 0,
                            y: graphNode?.y ?? 0
                        }
                    };
                }),
                edges);
        }).catch(error => {
            console.error('ELK layout error:', error);
        });
    }

    private applyLayout(graph: XoGraph, nodes: Node[], edges: Edge[]): void {
        this.graph = graph;
        this.nodes = nodes;
        this.edges = edges;
        this.maxLabelLength = this.getMaxLabelLength(nodes);
        this.updateConnectableSides();
        this.bidirectionalConnectionBuilder.nodeSize.width = this.getNodeWidth();
        this.bidirectionalConnectionBuilder.nodeSize.height = this.getNodeHeight();
        // compute bidirectional edges
        const edgeKeys = new Set(edges.map(edge => edge.source + '->' + edge.target));
        this.bidirectionalEdgeIds = new Set(edges
            .filter(edge => !this.isLoop(edge))
            .filter(edge => edgeKeys.has(edge.target + '->' + edge.source))
            .map(edge => edge.id)
        );
        // compute loop nodes
        this.loopNodeIds = new Set(edges
            .filter(edge => this.isLoop(edge))
            .map(edge => edge.source)
        );
        this.cdr.detectChanges();
    }

    private getMaxLabelLength(nodes: Node[]): number {
        return nodes.reduce((max, node) => Math.max(max, node.label.length), 0);
    }

    private updateConnectableSides(): void {
        switch (this.graph?.layout) {
            case 'BT':
                this.outputSide = EFConnectableSide.TOP;
                this.inputSide = EFConnectableSide.BOTTOM;
                this.loopOutputSide = EFConnectableSide.LEFT;
                this.loopInputSide = EFConnectableSide.TOP;
                break;
            case 'LR':
                this.outputSide = EFConnectableSide.RIGHT;
                this.inputSide = EFConnectableSide.LEFT;
                this.loopOutputSide = EFConnectableSide.TOP;
                this.loopInputSide = EFConnectableSide.LEFT;
                break;
            case 'RL':
                this.outputSide = EFConnectableSide.LEFT;
                this.inputSide = EFConnectableSide.RIGHT;
                this.loopOutputSide = EFConnectableSide.TOP;
                this.loopInputSide = EFConnectableSide.RIGHT;
                break;
            case 'TB':
            default:
                this.outputSide = EFConnectableSide.BOTTOM;
                this.inputSide = EFConnectableSide.TOP;
                this.loopOutputSide = EFConnectableSide.LEFT;
                this.loopInputSide = EFConnectableSide.TOP;
                break;
        }
    }

    onFullRendered(): void {
        if (this.initialUpdate) {
            this.initialUpdate = false;
            this.recenter();
        } else {
            this.graphVisible.set(true);
        }
    }

    onSelectionChange(event: FSelectionChangeEvent): void {
        this.nodes.forEach(node => node.selected = false);
        if (event.nodeIds.length > 0) {
            const nodeId = event.nodeIds[0];
            const node = this.nodes.find(n => n.id === nodeId);
            if (node) {
                node.selected = true;
            }
        }
    }

    getOutputConnectableSide(node: Node): EFConnectableSide {
        return this.hasLoop(node) ? this.loopOutputSide : this.outputSide;
    }

    getInputConnectableSide(node: Node): EFConnectableSide {
        return this.hasLoop(node) ? this.loopInputSide : this.inputSide;
    }

    getConnectionBehavior(edge: Edge): EFConnectionBehavior {
        return this.isLoop(edge) ? EFConnectionBehavior.FIXED : EFConnectionBehavior.FLOATING;
    }

    getConnectionType(edge: Edge): EFConnectionType | string {
        if (this.isBidirectional(edge)) {
            return BIDIRECTIONAL_CONNECTION_TYPE;
        }
        if (this.isLoop(edge)) {
            return LOOP_CONNECTION_TYPE;
        }
        return EFConnectionType.STRAIGHT;
    }

    getConnectionOffset(edge: Edge): number {
        return this.isBidirectional(edge) ? this.getNodeWidth() * BIDIRECTIONAL_CONNECTION_OFFSET_RATIO : CONNECTION_OFFSET;
    }

    getLabelPosition(edge: Edge): number {
        return this.isBidirectional(edge) ? EDGE_LABEL_POSITION + BIDIRECTIONAL_LABEL_OFFSET_RATIO : EDGE_LABEL_POSITION;
    }

    isBidirectional(edge: Edge): boolean {
        return this.bidirectionalEdgeIds.has(edge.id);
    }

    isLoop(edge: Edge): boolean {
        return edge.source === edge.target;
    }

    hasLoop(node: Node): boolean {
        return this.loopNodeIds.has(node.id);
    }

    nodeLabelMouseDown(node: Node, event: MouseEvent) {
        if (node.tooltip) {
            event.stopPropagation();
        }
    }

    nodeLabelClick(node: Node) {
        if (node.orderId && this.intentDetails) {
            this.documentService.openDocument(
                new XoOrderOverviewEntry(undefined, node.orderId, this.intentDetails.id)
            );
        }
    }

    calculateNodeWidth(maxLabelLength: number): number {
        return NODE_BASE_WIDTH + maxLabelLength * 8;
    }

    getNodeWidth(): number {
        return this.calculateNodeWidth(this.maxLabelLength);
    }

    getNodeHeight(): number {
        return NODE_BASE_HEIGHT;
    }

    getSourceNodeId(nodeId: string): string {
        return nodeId + '-target';
    }

    getTargetNodeId(nodeId: string): string {
        return nodeId + '-source';
    }
}
