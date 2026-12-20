import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output, SimpleChanges, OnInit, AfterViewInit, ElementRef, ViewChildren, QueryList, ChangeDetectionStrategy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { HttpClientModule } from '@angular/common/http';
import { GameService, ValidationState } from '../../services/game.service';

@Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'app-triangle',
  standalone: true,
  imports: [MatFormFieldModule, MatInputModule, FormsModule, CommonModule, HttpClientModule],
  templateUrl: './triangle.component.html',
  styleUrl: './triangle.component.scss'
})
export class TriangleComponent implements OnInit, AfterViewInit {
  isReady = false;
  @Input() submitted = false;
  @Output() valuesSubmitted = new EventEmitter<Record<number, string>>();
  @Output() valuesChanged = new EventEmitter<Record<number, string>>();

  @Input() displayOnly = false;
  @Input() displayValues?: Record<number, string>;
  @Input() letters?: string[];
  @Input() category?: string;
  @Input() resetCounter = 0;
  @Input() aggregatedCorrect?: Record<number, boolean>;
  @Input() aggregatedValidation?: Record<number, ValidationState>;
  @Input() allWrong = false;
  @Input() size: 4 | 5 = 5;
  @Input() initialValues?: Record<number, string>;
  // Position -> current puzzle's letter for corners revealed by difficulty.
  @Input() lockedLetters: Record<number, string> = {};

  letterValues = ["A","V","P","A","P","U","L","G","R","A","P","E"];
  inputValues: Record<number, string> = {};

  @ViewChildren('triangleInput') inputs!: QueryList<ElementRef<HTMLInputElement>>;

  // Dynamic circles array based on size
  get circles(): number[] {
    return this.size === 4
      ? Array.from({ length: 9 }, (_, i) => i + 1)
      : Array.from({ length: 12 }, (_, i) => i + 1);
  }

  get totalCircles(): number {
    return this.size === 4 ? 9 : 12;
  }

  // Neighbor map for arrow key navigation (5-letter puzzles)
  // Follows word paths: left leg (1-2-4-6-8), right leg (1-3-5-7-12), bottom (8-9-10-11-12)
  private readonly neighbors5: Record<number, { up?: number; down?: number; left?: number; right?: number }> = {
    1:  { down: 2, left: 2, right: 3 },       // apex: down defaults to left leg
    2:  { up: 1, down: 4, right: 3 },         // left leg
    3:  { up: 1, down: 5, left: 2 },          // right leg
    4:  { up: 2, down: 6, right: 5 },         // left leg
    5:  { up: 3, down: 7, left: 4 },          // right leg
    6:  { up: 4, down: 8, right: 7 },         // left leg
    7:  { up: 5, down: 12, left: 6 },         // right leg
    8:  { up: 6, right: 9 },                  // bottom-left corner
    9:  { left: 8, right: 10 },               // bottom
    10: { left: 9, right: 11 },               // bottom
    11: { left: 10, right: 12 },              // bottom
    12: { up: 7, left: 11 }                   // bottom-right corner
  };

  // Neighbor map for 4-letter puzzles
  // Triangle layout:    1
  //                    2 3
  //                   4   5
  //                  6 7 8 9
  private readonly neighbors4: Record<number, { up?: number; down?: number; left?: number; right?: number }> = {
    1:  { down: 2, left: 2, right: 3 },       // apex
    2:  { up: 1, down: 4, right: 3 },         // left leg
    3:  { up: 1, down: 5, left: 2 },          // right leg
    4:  { up: 2, down: 6, right: 5 },         // left leg
    5:  { up: 3, down: 9, left: 4 },          // right leg
    6:  { up: 4, right: 7 },                  // bottom-left corner
    7:  { left: 6, right: 8 },                // bottom
    8:  { left: 7, right: 9 },                // bottom
    9:  { up: 5, left: 8 }                    // bottom-right corner
  };

  get neighbors(): Record<number, { up?: number; down?: number; left?: number; right?: number }> {
    return this.size === 4 ? this.neighbors4 : this.neighbors5;
  }

  // Linear order for auto-advance (top-to-bottom, left-to-right reading order)
  private readonly circleOrder5 = [8, 6, 4, 2, 1, 3, 5, 7, 12, 8, 9, 10, 11, 12];
  private readonly circleOrder4 = [6, 4, 2, 1, 3, 5, 9, 6, 7, 8, 9];

  get circleOrder(): number[] {
    return this.size === 4 ? this.circleOrder4 : this.circleOrder5;
  }

  // Where an arrow lands when its target is a locked corner: locked -> from -> new target
  private readonly lockedArrowTargets5: Record<number, Record<number, number>> = {
    8: { 6: 9, 9: 6 },
    1: { 2: 3, 3: 2 }
  };
  private readonly lockedArrowTargets4: Record<number, Record<number, number>> = {
    6: { 4: 7, 7: 4 },
    1: { 2: 3, 3: 2 }
  };

  private get lockedArrowTargets(): Record<number, Record<number, number>> {
    return this.size === 4 ? this.lockedArrowTargets4 : this.lockedArrowTargets5;
  }

  constructor(private gameService: GameService) {}

  ngOnInit(): void {
    // In displayOnly mode, always sync inputValues and answer key from props
    if (this.displayOnly) {
      this.syncDisplayValues();
      this.syncLetterValues();
      return;
    }

    // Normal mode: load today's game if no override
    if (Array.isArray(this.letters) && this.letters.length === this.totalCircles) {
      this.letterValues = this.letters.map(l => (l ?? '').toString().toUpperCase());
      this.applyInitialValues();
      return;
    }

    this.gameService.getTodayGame().subscribe(game => {
      // The parent's puzzle wins: a late response must not overwrite a past date.
      if (Array.isArray(this.letters) && this.letters.length === this.totalCircles) return;

      const expectedLength = game.size === 4 ? 9 : 12;
      if (Array.isArray(game.letters) && game.letters.length === expectedLength) {
        this.letterValues = game.letters;
        if (!this.category) this.category = game.category;
      }
      this.applyInitialValues();
    });
  }

  private applyInitialValues(): void {
    if (!this.initialValues) return;
    for (const k of Object.keys(this.initialValues)) {
      const pos = Number(k);
      if (!this.aggregatedCorrect?.[pos] && !this.isLocked(pos)) {
        this.inputValues[pos] = (this.initialValues[pos] ?? '').toUpperCase();
      }
    }
  }

  ngAfterViewInit(): void {
    // In displayOnly mode, show on the next tick (no layout calculations needed).
    // Setting it here, after the view was checked, throws NG0100 in development (#62).
    if (this.displayOnly) {
      setTimeout(() => {
        this.isReady = true;
      });
      return;
    }
    // Wait for letters data to be loaded before showing
    this.checkReadyState();
  }

  private checkReadyState(): void {
    // Only become ready when we have valid letters data
    const expectedLength = this.size === 4 ? 9 : 12;
    if (this.letters && this.letters.length === expectedLength) {
      // Small delay to ensure layout is complete
      setTimeout(() => {
        this.isReady = true;
      }, 50);
    } else {
      // Check again in a bit
      setTimeout(() => this.checkReadyState(), 50);
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    // Always sync inputValues and answer key in displayOnly mode
    if (this.displayOnly) {
      if (changes['displayValues'] || changes['displayOnly']) {
        this.syncDisplayValues();
      }
      if (changes['letters'] || changes['displayOnly']) {
        this.syncLetterValues();
      }
    }

    // When letters change (new game loaded), reset ready state and re-check
    if (changes['letters'] && !changes['letters'].firstChange && !this.displayOnly) {
      this.isReady = false;
      this.checkReadyState();
    }

    // If parent provides category via input, prefer it (no-op otherwise)
    if (changes['category'] && typeof this.category === 'string') {
      // keep this.category as provided
    }

    if (changes['lockedLetters'] && !this.displayOnly) {
      this.applyLockedLetters();
    }

    // clear inputs when parent triggers a reset, but preserve correct letters
    if (changes['resetCounter'] && !this.displayOnly) {
      this.inputValues = {};
      // Re-sync any letters that are marked as correct (including hints)
      if (this.aggregatedCorrect && Array.isArray(this.letterValues)) {
        for (let i = 0; i < this.letterValues.length; i++) {
          const circle = i + 1;
          if (this.aggregatedCorrect[circle]) {
            this.inputValues[circle] = this.answerFor(circle, i);
          }
        }
      }
      // Restore saved in-progress values for non-correct positions
      this.applyInitialValues();
      this.applyLockedLetters();
      // Emit the cleared/updated values so parent stays in sync
      this.valuesChanged.emit({ ...this.inputValues });
    }

    // emit a snapshot only when submitted changes to true (live submissions).
    // ngOnChanges runs during the parent's change detection, and the parent's handler
    // changes its own template state (the win modal, the red flash), which throws NG0100
    // in development (#71). Emit after this pass instead; zone.js re-renders afterward.
    if (changes['submitted'] && this.submitted && !this.displayOnly) {
      const snapshot = { ...this.inputValues };
      queueMicrotask(() => this.valuesSubmitted.emit(snapshot));
    }

    // If letters change in normal mode, update answer key
    if (!this.displayOnly && changes['letters'] && Array.isArray(this.letters) && this.letters.length === this.totalCircles) {
      this.letterValues = this.letters.map(l => (l ?? '').toString().toUpperCase());
    }

    // Sync inputValues with aggregatedCorrect so correct letters persist
    if (
      changes['aggregatedCorrect'] &&
      this.aggregatedCorrect &&
      Array.isArray(this.letterValues)
    ) {
      for (let i = 0; i < this.letterValues.length; i++) {
        const circle = i + 1;
        if (this.aggregatedCorrect[circle]) {
          this.inputValues[circle] = this.answerFor(circle, i);
        }
      }
    }

    // Apply restored inputs when initialValues arrive asynchronously
    if (changes['initialValues'] && !this.displayOnly) {
      this.applyInitialValues();
    }
  }

  isLocked(circle: number): boolean {
    return !!this.lockedLetters[circle];
  }

  // Locked letters come from the current puzzle, so they win over a stale letterValues.
  answerFor(circle: number, index: number): string {
    return this.lockedLetters[circle] || this.letterValues[index];
  }

  lockedLabel(circle: number): string | null {
    if (!this.isLocked(circle)) return null;
    const corner = circle === 1 ? 'top' : 'bottom-left';
    return `Locked ${corner} corner, letter ${this.lockedLetters[circle]}`;
  }

  private applyLockedLetters(): void {
    for (const k of Object.keys(this.lockedLetters)) {
      const pos = Number(k);
      this.inputValues[pos] = this.lockedLetters[pos];
    }
  }

  private isCircleDisabled(circle: number): boolean {
    return !!this.aggregatedCorrect?.[circle] || this.isLocked(circle) || this.submitted || this.displayOnly;
  }

  private syncDisplayValues() {
    this.inputValues = {};
    if (this.displayValues) {
      for (const k of Object.keys(this.displayValues)) {
        const key = Number(k);
        this.inputValues[key] = (this.displayValues[key] ?? '').toString().toUpperCase();
      }
    }
  }

  private syncLetterValues() {
    if (Array.isArray(this.letters) && this.letters.length === this.totalCircles) {
      this.letterValues = this.letters.map(l => (l ?? '').toString().toUpperCase());
    }
  }

  // called from template to normalize user input to a single uppercase char
  onModelChange(value: string, circle: number) {
    const v = (value ?? '').toString().toUpperCase().slice(0, 1);
    this.inputValues[circle] = v;
    this.valuesChanged.emit({ ...this.inputValues });

    // Auto-advance to next circle if a letter was entered
    if (v.length === 1) {
      this.focusNextCircle(circle);
    }
  }

  // Check if a circle is available for input (not correct and not already filled)
  private isCircleAvailable(circle: number): boolean {
    // Skip if already marked correct
    if (this.aggregatedCorrect?.[circle] || this.isLocked(circle)) {
      return false;
    }
    // Skip if already has a value typed
    const value = this.inputValues[circle] ?? '';
    if (value.trim() !== '') {
      return false;
    }
    return true;
  }

  // Focus the next available circle in reading order
  private focusNextCircle(currentCircle: number): void {
    const currentIndex = this.circleOrder.indexOf(currentCircle);
    if (currentIndex === -1) return;

    // Look for next circle that is available
    for (let i = currentIndex + 1; i < this.circleOrder.length; i++) {
      const nextCircle = this.circleOrder[i];
      if (this.isCircleAvailable(nextCircle)) {
        const idx = this.circles.indexOf(nextCircle);
        const input = this.inputs.get(idx);
        if (input) {
          input.nativeElement.focus();
        }
        return;
      }
    }
  }

  // Focus the previous available circle in reading order
  private focusPrevCircle(currentCircle: number): void {
    const currentIndex = this.circleOrder.indexOf(currentCircle);
    if (currentIndex === -1) return;

    // Look for previous circle that isn't already correct (allow filled circles for backspace)
    for (let i = currentIndex - 1; i >= 0; i--) {
      const prevCircle = this.circleOrder[i];
      if (!this.aggregatedCorrect?.[prevCircle] && !this.isLocked(prevCircle)) {
        const idx = this.circles.indexOf(prevCircle);
        const input = this.inputs.get(idx);
        if (input) {
          input.nativeElement.focus();
        }
        return;
      }
    }
  }

  isCorrect(circle: number, index: number): boolean {
    if (this.isLocked(circle)) return true;
    // In displayOnly mode, always show correctness
    if (this.displayOnly || this.submitted) {
      return (
        this.valueFor(circle)?.trim().toUpperCase() ===
        this.letterValues[index]?.toUpperCase()
      );
    }
    return false;
  }

  isWrongPosition(circle: number): boolean {
    if (this.displayOnly || this.submitted) {
      if (this.aggregatedValidation) {
        return this.aggregatedValidation[circle] === 'wrong-position';
      }
    }
    return false;
  }

  isPresent(circle: number): boolean {
    if (this.displayOnly || this.submitted) {
      if (this.aggregatedValidation) {
        return this.aggregatedValidation[circle] === 'present';
      }
    }
    return false;
  }

  private valueFor(circle: number): string {
    // Always prefer displayValues in displayOnly mode
    if (this.displayOnly && this.displayValues) {
      return (this.displayValues[circle] ?? '').toString();
    }
    return (this.inputValues[circle] ?? '').toString();
  }

  // Move focus based on arrow key using neighbor map
  onInputKeydown(event: KeyboardEvent, circle: number) {
    // Handle backspace on empty circle - move to previous
    if (event.key === 'Backspace') {
      const currentValue = this.inputValues[circle] ?? '';
      if (currentValue === '') {
        this.focusPrevCircle(circle);
        event.preventDefault();
      }
      return;
    }

    const circleNeighbors = this.neighbors[circle];
    if (!circleNeighbors) return;

    let targetCircle: number | undefined;

    switch (event.key) {
      case 'ArrowUp':
        targetCircle = circleNeighbors.up;
        break;
      case 'ArrowDown':
        targetCircle = circleNeighbors.down;
        break;
      case 'ArrowLeft':
        targetCircle = circleNeighbors.left;
        break;
      case 'ArrowRight':
        targetCircle = circleNeighbors.right;
        break;
    }

    if (targetCircle !== undefined && this.isLocked(targetCircle)) {
      const nextTarget = this.lockedArrowTargets[targetCircle]?.[circle];
      if (nextTarget === undefined || this.isCircleDisabled(nextTarget)) {
        event.preventDefault();
        return;
      }
      targetCircle = nextTarget;
    }

    if (targetCircle !== undefined) {
      const idx = this.circles.indexOf(targetCircle);
      const input = this.inputs.get(idx);
      if (input) {
        input.nativeElement.focus();
        event.preventDefault();
      }
    }
  }
}


