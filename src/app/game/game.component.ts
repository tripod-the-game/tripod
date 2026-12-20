import { AfterViewChecked, Component, ElementRef, OnInit, NgZone, ViewChild, ChangeDetectionStrategy } from "@angular/core";
import confetti from 'canvas-confetti';
import { CommonModule } from "@angular/common";
import { RouterModule } from "@angular/router";
import { TriangleComponent } from "../triangle/triangle.component";
import { SubmitButtonComponent } from "../submit-button/submit-button.component";
import { ResetButtonComponent } from "../reset-button/reset-button.component";
import { PastSubmissionsComponent } from "../past-submissions/past-submissions.component";
import { PastDateSelectorComponent } from "../past-date-selector/past-date-selector.component";
import { Observable } from "rxjs";
import { GAME_RETRY_TIMEOUT_MS, GameData, GameService, ValidationState } from "../../services/game.service";
import { LoaderService } from "../../services/loader.service";
import { HapticService } from "../../services/haptic.service";
import { ShareService } from "../../services/share.service";
import { StateService, Submission, DateState } from "../../services/state.service";
import { StatsService } from "../../services/stats.service";
import { StatsComponent } from "../stats/stats.component";
import { HowToPlayComponent } from "../how-to-play/how-to-play.component";
import {
  DIFFICULTY_LABELS,
  Difficulty,
  EasierDifficulty,
  isEasierMove,
  lockedPositionsFor,
  normalizeDifficulty,
} from "../../services/difficulty";

const NO_LOCKED_LETTERS: Readonly<Record<number, string>> = Object.freeze({});

interface DiagramDot {
  x: number;
  y: number;
  corner?: 'top' | 'bottom-left';
}

// Evenly spaced dots on a symmetric triangle, `perSide` dots along each edge.
function buildDiagramDots(perSide: number): readonly DiagramDot[] {
  const [apexX, apexY, halfBase, height] = [28, 5, 23, 40];
  const steps = perSide - 1;
  const dots: DiagramDot[] = [{ x: apexX, y: apexY, corner: 'top' }];
  for (let i = 1; i < steps; i++) {
    const offset = (halfBase * i) / steps;
    const y = apexY + (height * i) / steps;
    dots.push({ x: apexX - offset, y }, { x: apexX + offset, y });
  }
  for (let i = 0; i <= steps; i++) {
    dots.push({
      x: apexX - halfBase + (2 * halfBase * i) / steps,
      y: apexY + height,
      ...(i === 0 ? { corner: 'bottom-left' as const } : {}),
    });
  }
  return dots;
}

const DIAGRAM_DOTS_4 = buildDiagramDots(4);
const DIAGRAM_DOTS_5 = buildDiagramDots(5);

@Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: "app-game",
  standalone: true,
  imports: [
    CommonModule,
    RouterModule,
    TriangleComponent,
    SubmitButtonComponent,
    ResetButtonComponent,
    PastSubmissionsComponent,
    PastDateSelectorComponent,
    StatsComponent,
    HowToPlayComponent,
  ],
  templateUrl: "./game.component.html",
  styleUrls: ["./game.component.scss"],
})
export class GameComponent implements OnInit, AfterViewChecked {
  // Word position mapping based on puzzle size
  private readonly WORD_POSITIONS_5 = {
    wordOne: [8, 6, 4, 2, 1],      // left edge (5-letter)
    wordTwo: [1, 3, 5, 7, 12],     // right edge
    wordThree: [8, 9, 10, 11, 12]  // bottom row
  };

  private readonly WORD_POSITIONS_4 = {
    wordOne: [6, 4, 2, 1],         // left edge (4-letter)
    wordTwo: [1, 3, 5, 9],         // right edge
    wordThree: [6, 7, 8, 9]        // bottom row
  };

  // Current puzzle size (4 or 5 letter words)
  currentSize: 4 | 5 = 5;

  get WORD_POSITIONS() {
    return this.currentSize === 4 ? this.WORD_POSITIONS_4 : this.WORD_POSITIONS_5;
  }

  get totalCircles(): number {
    return this.currentSize === 4 ? 9 : 12;
  }

  submitted = false;
  submissions: Submission[] = [];
  resetCounter = 0;
  showPast = false;
  congratsOpen = false;
  allWrong = false;
  submitShake = false;
  resetShake = false;
  revealShake = false;
  showRevealConfirm = false;
  showLastHintConfirm = false;
  showStats = false;
  showHowToPlay = false;
  lastHintPosition?: number;
  maxHints = 3;
  puzzleUnavailable = false;
  difficultyDialogOpen = false;
  @ViewChild('difficultyLink') private difficultyLink?: ElementRef<HTMLElement>;
  @ViewChild('difficultyRow') private difficultyRow?: ElementRef<HTMLElement>;
  @ViewChild('difficultyCancel') private difficultyCancel?: ElementRef<HTMLButtonElement>;
  @ViewChild('difficultyDialog') private difficultyDialog?: ElementRef<HTMLElement>;
  // Applied after render, once `inert` and the link reflect the new state.
  private pendingFocus?: 'dialog' | 'link';
  private lastRequestedDate?: Date;
  private loadRequestId = 0;
  // True from a load's start until its response applies. Nothing may be played in this window.
  private loadInFlight = false;
  // Set only once this date's puzzle has applied, so locks never use the previous puzzle.
  private loadedGameDate?: string;
  private hasResultForDate = false;
  // The previous puzzle's locked letters, which can linger in the triangle while loading.
  private outgoingLockedLetters: Record<number, string> = {};
  private lockedLettersCache?: {
    letters: string[];
    positionsKey: string;
    value: Record<number, string>;
  };

  private gameStateByDate: Record<string, DateState> = {};

  // Current game state (computed from gameStateByDate)
  get hintsUsed(): number {
    return this.currentGameDate ? (this.gameStateByDate[this.currentGameDate]?.hintsUsed ?? 0) : 0;
  }

  get hintedPositions(): Set<number> {
    const positions = this.currentGameDate ? (this.gameStateByDate[this.currentGameDate]?.hintedPositions ?? []) : [];
    return new Set(positions);
  }

  get revealed(): boolean {
    return this.currentGameDate ? (this.gameStateByDate[this.currentGameDate]?.revealed ?? false) : false;
  }

  get difficulty(): Difficulty {
    return this.currentGameDate
      ? normalizeDifficulty(this.gameStateByDate[this.currentGameDate]?.difficulty)
      : 'hard';
  }

  get lockedPositions(): number[] {
    if (!this.currentGameDate || this.loadedGameDate !== this.currentGameDate) return [];
    return lockedPositionsFor(this.difficulty, this.currentSize);
  }

  // Keeps one object per lock set so the triangle sees a change only when locks change.
  get lockedLetters(): Record<number, string> {
    const positions = this.lockedPositions;
    const letters = this.currentLetters;
    if (positions.length === 0 || !letters) return NO_LOCKED_LETTERS;

    const positionsKey = positions.join(',');
    const cache = this.lockedLettersCache;
    if (cache && cache.letters === letters && cache.positionsKey === positionsKey) {
      return cache.value;
    }

    const value: Record<number, string> = {};
    for (const pos of positions) {
      const letter = (letters[pos - 1] ?? '').toUpperCase();
      if (letter) value[pos] = letter;
    }
    this.lockedLettersCache = { letters, positionsKey, value };
    return value;
  }

  get canChangeDifficulty(): boolean {
    const date = this.currentGameDate;
    return !!date &&
      this.loadedGameDate === date &&
      !this.puzzleUnavailable &&
      !this.submitted &&
      !this.hasResultForDate &&
      !this.revealed &&
      !this.isAllCorrect &&
      !this.submissions.some((s) => s.date === date);
  }

  canMoveTo(target: Difficulty): boolean {
    return this.canChangeDifficulty && isEasierMove(this.difficulty, target);
  }

  get difficultyLoading(): boolean {
    return this.loadInFlight;
  }

  get difficultyMoves(): EasierDifficulty[] {
    return (['medium', 'easy'] as const).filter((mode) => this.canMoveTo(mode));
  }

  get difficultyLabel(): string {
    return DIFFICULTY_LABELS[this.difficulty];
  }

  get difficultyActionable(): boolean {
    return !this.difficultyLoading && this.difficultyMoves.length > 0;
  }

  // Empty means the row shows nothing: loading, or locked Hard.
  get difficultyLinkText(): string {
    if (this.difficultyLoading) return '';
    if (this.difficultyMoves.length > 0) {
      return this.difficulty === 'hard' ? 'Need a head start?' : `${this.difficultyLabel} · Make easier`;
    }
    return this.difficulty === 'hard' ? '' : `${this.difficultyLabel} mode`;
  }

  get difficultyDiagramDots(): readonly DiagramDot[] {
    return this.currentSize === 4 ? DIAGRAM_DOTS_4 : DIAGRAM_DOTS_5;
  }

  isDotRevealed(mode: EasierDifficulty, dot: DiagramDot): boolean {
    return dot.corner === 'bottom-left' || (dot.corner === 'top' && mode === 'easy');
  }

  difficultyMoveLabel(target: EasierDifficulty): string {
    return DIFFICULTY_LABELS[target];
  }

  // Names only the corners this move newly reveals.
  difficultyRevealText(target: EasierDifficulty): string {
    if (target === 'medium') return 'Reveals bottom-left';
    return this.difficulty === 'medium' ? 'Reveals top corner' : 'Reveals bottom-left and top corners';
  }

  openDifficultyDialog(): void {
    if (this.difficultyMoves.length > 0) {
      this.difficultyDialogOpen = true;
      this.pendingFocus = 'dialog';
    }
  }

  selectDifficulty(target: Difficulty): void {
    if (!this.difficultyDialogOpen) return;
    this.difficultyDialogOpen = false;
    this.pendingFocus = 'link';
    if (target === 'hard' || !this.currentGameDate || !this.canMoveTo(target)) return;

    const date = this.currentGameDate;
    const state: DateState = {
      ...(this.gameStateByDate[date] ?? { hintsUsed: 0, hintedPositions: [], revealed: false }),
      difficulty: target,
    };
    this.gameStateByDate[date] = state;
    this.triangleInputValues = { ...this.triangleInputValues, ...this.lockedLetters };

    // Not persistState: a move must never rewrite tripod_submissions.
    try {
      this.stateService.saveDateState(date, state);
    } catch { /* the mode still applies for this session */ }
    try {
      this.stateService.saveInputValues(date, this.triangleInputValues);
    } catch { /* locked letters are derived, so nothing is lost */ }
  }

  cancelDifficulty(): void {
    if (this.difficultyDialogOpen) this.pendingFocus = 'link';
    this.difficultyDialogOpen = false;
  }

  // Cycles the dialog's enabled buttons. Focus anywhere else goes to Cancel.
  trapDifficultyFocus(event: Event): void {
    event.preventDefault();
    const buttons = Array.from(
      this.difficultyDialog?.nativeElement.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []
    );
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) {
      this.difficultyCancel?.nativeElement.focus();
      return;
    }
    const step = (event as KeyboardEvent).shiftKey ? -1 : 1;
    buttons[(index + step + buttons.length) % buttons.length].focus();
  }

  ngAfterViewChecked(): void {
    const target = this.pendingFocus;
    if (!target) return;
    this.pendingFocus = undefined;

    // Never falls through to the triangle, so the phone keyboard stays closed.
    // The row is the fallback for states with no visible link (loading, locked Hard).
    const element = target === 'dialog' ? this.difficultyCancel : this.difficultyLink ?? this.difficultyRow;
    element?.nativeElement.focus();
  }

  private setRevealed(value: boolean): void {
    if (!this.currentGameDate) return;
    if (!this.gameStateByDate[this.currentGameDate]) {
      this.gameStateByDate[this.currentGameDate] = { hintsUsed: 0, hintedPositions: [], revealed: false };
    }
    this.gameStateByDate[this.currentGameDate].revealed = value;
  }

  // letters & category loaded for current game (today by default)
  currentLetters?: string[];
  currentCategory?: string;
  currentWords?: { wordOne: string; wordTwo: string; wordThree: string };
  // track current game id (MMDDYY) so we can associate submissions
  currentGameDate?: string;

  // added property to store triangle input values
  triangleInputValues: Record<number, string> = {};

  constructor(
    private gameService: GameService,
    private loaderService: LoaderService,
    private hapticService: HapticService,
    private shareService: ShareService,
    private stateService: StateService,
    private statsService: StatsService,
    private ngZone: NgZone
  ) {}

  private readonly TUTORIAL_SEEN_KEY = 'tripod_seen_tutorial';

  ngOnInit(): void {
    // Show tutorial automatically on first visit
    if (!localStorage.getItem(this.TUTORIAL_SEEN_KEY)) {
      this.showHowToPlay = true;
      localStorage.setItem(this.TUTORIAL_SEEN_KEY, '1');
    }

    // Load all persisted submissions on startup
    this.submissions = this.stateService.loadSubmissions();

    // On initial load, fetch today's game and restore saved state for this date
    const today = this.gameService.getTodayEST();
    this.loadGame(today);
  }

  // Fetches the puzzle for the given date and applies it, or shows the
  // "puzzle unavailable" empty state if neither the network nor the
  // localStorage cache had a usable copy (e.g. first launch while offline).
  private loadGame(date: Date, request$: Observable<GameData> = this.gameService.getGameForDate(date)): void {
    const requestId = ++this.loadRequestId;
    // During a superseded load the triangle still holds the first puzzle's corners.
    if (!this.loadInFlight) {
      this.outgoingLockedLetters = this.lockedLetters;
    }
    this.loadInFlight = true;
    this.loadedGameDate = undefined;
    this.cancelDifficulty();
    this.lastRequestedDate = date;
    this.currentGameDate = this.formatDateKey(date);
    this.restoreDateState(this.currentGameDate);

    request$.subscribe((game) => {
      // A newer request owns the screen and the loader.
      if (requestId !== this.loadRequestId) return;

      this.loadInFlight = false;
      this.outgoingLockedLetters = {};
      if (game.available) {
        this.currentSize = game.size;
        this.currentLetters = game.letters;
        this.currentCategory = game.category;
        this.currentWords = {
          wordOne: game.wordOne || '',
          wordTwo: game.wordTwo || '',
          wordThree: game.wordThree || ''
        };
        this.loadedGameDate = this.currentGameDate;
        this.hasResultForDate = this.lookUpResultForDate(this.currentGameDate!);
        // Restore in-progress inputs for this date
        this.triangleInputValues = this.stateService.loadInputValues(this.currentGameDate!);
        // Keep submitted=true if the game was already solved or revealed
        this.submitted = this.revealed || this.isAllCorrect;
        this.puzzleUnavailable = false;
        this.resetCounter++;
      } else {
        this.currentLetters = undefined;
        this.currentCategory = undefined;
        this.currentWords = undefined;
        this.puzzleUnavailable = true;
      }
      this.loaderService.markReady();
    });
  }

  retryLoad(): void {
    // The focused Retry button can still be activated by keyboard behind the loader.
    if (!this.lastRequestedDate || this.loadInFlight) return;
    this.loaderService.showUntilReady(500, GAME_RETRY_TIMEOUT_MS);
    this.loadGame(
      this.lastRequestedDate,
      this.gameService.getGameForDate(this.lastRequestedDate, GAME_RETRY_TIMEOUT_MS)
    );
  }

  private restoreDateState(date: string): void {
    const saved = this.stateService.loadDateState(date);
    if (saved) {
      // After a failed write, memory can hold an easier mode than storage. Moves only go easier.
      const inMemory = normalizeDifficulty(this.gameStateByDate[date]?.difficulty);
      this.gameStateByDate[date] = isEasierMove(normalizeDifficulty(saved.difficulty), inMemory)
        ? { ...saved, difficulty: inMemory as EasierDifficulty }
        : saved;
    }
  }

  // tripod_stats can hold valid JSON that is not an array.
  private lookUpResultForDate(date: string): boolean {
    const results: unknown = this.statsService.getResults();
    return Array.isArray(results) && results.some((r) => r?.date === date);
  }

  private persistState(): void {
    if (!this.currentGameDate) return;
    this.stateService.saveSubmissions(this.submissions);
    const state = this.gameStateByDate[this.currentGameDate] ?? { hintsUsed: 0, hintedPositions: [], revealed: false };
    this.stateService.saveDateState(this.currentGameDate, state);
  }

  private recordStats(solved: boolean): void {
    if (!this.currentGameDate) return;
    this.statsService.recordResult({
      date: this.currentGameDate,
      solved,
      attempts: this.filteredSubmissions.length,
      hintsUsed: this.hintsUsed,
      revealed: this.revealed,
      difficulty: this.difficulty,
    });
    this.hasResultForDate = true;
  }

  onSubmit(): void {
    if (this.loadInFlight || this.hasNoNewInput || this.submitted) {
      this.hapticService.error();
      this.submitShake = true;
      setTimeout(() => {
        this.submitShake = false;
      }, 400);
      return;
    }
    this.hapticService.submit();
    console.log("submissions: ", this.submissions);
    this.submitted = true;
  }

  onValuesChanged(values: Record<number, string>): void {
    this.triangleInputValues = { ...values };
    // The previous puzzle's corner must not be saved as a typed letter on the next date.
    if (this.loadInFlight) {
      for (const pos of Object.keys(this.outgoingLockedLetters)) {
        delete this.triangleInputValues[Number(pos)];
      }
      // The board still shows the previous puzzle, so it must not overwrite this date's letters.
      return;
    }
    if (this.currentGameDate) {
      this.stateService.saveInputValues(this.currentGameDate, this.triangleInputValues);
    }
  }

  onValuesSubmitted(rawValues: Record<number, string>): void {
    // Don't record submissions when answer was revealed or game is already solved
    if (this.loadInFlight || this.revealed || this.isAllCorrect) {
      return;
    }

    const locked = this.lockedLetters;
    const isLockedPosition = (key: string) => !!locked[Number(key)];
    // Locked letters alone are not a guess.
    if (
      Object.keys(locked).length > 0 &&
      !Object.entries(rawValues).some(([key, value]) => !isLockedPosition(key) && value?.trim())
    ) {
      return;
    }

    // Locked corners always submit the current puzzle's letter.
    const values: Record<number, string> = { ...rawValues, ...locked };
    this.triangleInputValues = { ...values };

    const validation: Record<number, ValidationState> = {};

    if (this.currentLetters) {
      // First pass: check for exact position matches (green)
      Object.entries(values).forEach(([key, value]) => {
        const pos = Number(key);
        const isExactMatch =
          value?.trim().toUpperCase() ===
          this.currentLetters?.[pos - 1]?.toUpperCase();
        validation[pos] = isExactMatch ? 'correct' : 'none';
      });

      // Second pass: check for word-in-wrong-position (yellow)
      if (this.currentWords) {
        this.checkWordWrongPosition(values, validation, 'wordOne');
        this.checkWordWrongPosition(values, validation, 'wordTwo');
        this.checkWordWrongPosition(values, validation, 'wordThree');
      }

      // Third pass: mark letters that exist in remaining unsolved positions (orange)
      const correctSoFar = this.aggregatedCorrectLetters;
      const remainingLetters: string[] = [];
      for (let i = 1; i <= this.totalCircles; i++) {
        if (!correctSoFar[i] && validation[i] !== 'correct') {
          remainingLetters.push((this.currentLetters[i - 1] ?? '').toUpperCase());
        }
      }
      Object.entries(values).forEach(([key, value]) => {
        const pos = Number(key);
        if (validation[pos] === 'none' && value?.trim()) {
          if (remainingLetters.includes(value.trim().toUpperCase())) {
            validation[pos] = 'present';
          }
        }
      });
    }

    this.submissions.push({
      date: this.currentGameDate,
      values: { ...values },
      validation,
    });
    this.persistState();

    // Check for all correct
    const isAllCorrect =
      this.currentLetters &&
      Object.values(values).length === this.totalCircles &&
      Object.values(validation).every((v) => v === 'correct');

    if (isAllCorrect) {
      this.hapticService.celebrate();
      this.congratsOpen = true;
      this.launchConfetti();
      this.recordStats(true);
    }

    // Feedback reflects the player's letters, so locked corners don't count.
    const playerValidation = Object.entries(validation)
      .filter(([key]) => !isLockedPosition(key))
      .map(([, v]) => v);

    // Check for all wrong (no correct and no wrong-position, including partial submissions)
    const isAllWrong =
      playerValidation.length > 0 &&
      playerValidation.every((v) => v === 'none');

    if (isAllWrong) {
      this.hapticService.error();
      this.allWrong = true;
      setTimeout(() => {
        this.allWrong = false;
      }, 600);
    } else if (!isAllCorrect) {
      // Some correct or wrong-position - give success feedback
      const hasCorrect = playerValidation.some((v) => v === 'correct');
      const hasWrongPosition = playerValidation.some((v) => v === 'wrong-position');
      if (hasCorrect) {
        this.hapticService.success();
      } else if (hasWrongPosition) {
        this.hapticService.warning();
      }
    }
  }

  /**
   * Check if the letters at a word's positions form a different valid word.
   * If so, mark those positions as 'wrong-position' (yellow) unless already 'correct'.
   */
  private checkWordWrongPosition(
    values: Record<number, string>,
    validation: Record<number, ValidationState>,
    wordKey: 'wordOne' | 'wordTwo' | 'wordThree'
  ): void {

    const positions = this.WORD_POSITIONS[wordKey];
    const enteredWord = positions
      .map((pos) => (values[pos] ?? '').trim().toUpperCase())
      .join('');

    // Skip if not all positions are filled
    if (enteredWord.length !== positions.length) {
      return;
    }

    // Get all valid words for this puzzle
    const validWords = [
      this.currentWords!.wordOne,
      this.currentWords!.wordTwo,
      this.currentWords!.wordThree
    ].filter((w) => w);

    // Check if entered word matches ANY valid puzzle word
    // but is NOT the correct word for these positions
    const correctWordForPosition = this.currentWords![wordKey];

    if (
      validWords.includes(enteredWord) &&
      enteredWord !== correctWordForPosition
    ) {
      // Mark positions as yellow (wrong-position) if not already green
      positions.forEach((pos) => {
        if (validation[pos] !== 'correct') {
          validation[pos] = 'wrong-position';
        }
      });
    }
  }

  onReset(): void {
    // Don't allow clear if puzzle is solved, or erase saved letters while a date is loading
    if (this.loadInFlight || this.isAllCorrect) {
      this.hapticService.error();
      this.resetShake = true;
      setTimeout(() => {
        this.resetShake = false;
      }, 400);
      return;
    }

    this.hapticService.tap();
    this.submitted = false;
    // Clear before incrementing resetCounter so triangle's applyInitialValues sees {}
    this.triangleInputValues = {};
    if (this.currentGameDate) {
      this.stateService.saveInputValues(this.currentGameDate, {});
    }
    this.resetCounter++;
    // Hints persist - triangle component preserves letters marked as correct
  }

  onRevealClick(): void {
    // If loading, unavailable, already revealed, or all correct, shake instead of showing modal
    if (this.loadInFlight || this.puzzleUnavailable || this.revealed || this.isAllCorrect) {
      this.hapticService.error();
      this.revealShake = true;
      setTimeout(() => {
        this.revealShake = false;
      }, 400);
      return;
    }
    this.hapticService.tap();
    this.showRevealConfirm = true;
  }

  onRevealAnswer(): void {
    if (this.loadInFlight || this.puzzleUnavailable) return;

    this.hapticService.tap();
    this.showRevealConfirm = false;
    this.setRevealed(true);
    this.submitted = true;

    // Fill in all correct letters
    if (this.currentLetters) {
      for (let i = 0; i < this.currentLetters.length; i++) {
        this.triangleInputValues[i + 1] = this.currentLetters[i];
      }
    }
    this.persistState();
    this.recordStats(false);
  }

  onRevealHint(): void {
    if (this.loadInFlight || this.hintsUsed >= this.maxHints || !this.currentLetters || !this.currentGameDate) {
      return;
    }

    // Find all positions that are not yet correct (from guessing or hints)
    const incorrectPositions: number[] = [];
    const correctLetters = this.aggregatedCorrectLetters;

    for (let i = 1; i <= this.totalCircles; i++) {
      if (!correctLetters[i]) {
        incorrectPositions.push(i);
      }
    }

    // If no incorrect positions left, nothing to hint
    if (incorrectPositions.length === 0) {
      return;
    }

    // Pick a random position from the incorrect ones
    const randomIndex = Math.floor(Math.random() * incorrectPositions.length);
    const positionToReveal = incorrectPositions[randomIndex];

    // If this is the last letter, show confirmation modal instead
    if (incorrectPositions.length === 1) {
      this.lastHintPosition = positionToReveal;
      this.showRevealConfirm = false;
      this.showLastHintConfirm = true;
      return;
    }

    // Reveal this letter
    this.hapticService.success();
    this.triangleInputValues[positionToReveal] = this.currentLetters[positionToReveal - 1];

    // Save hint to per-date storage
    if (!this.gameStateByDate[this.currentGameDate]) {
      this.gameStateByDate[this.currentGameDate] = { hintsUsed: 0, hintedPositions: [], revealed: false };
    }
    this.gameStateByDate[this.currentGameDate].hintedPositions.push(positionToReveal);
    this.gameStateByDate[this.currentGameDate].hintsUsed++;
    this.persistState();

    this.showRevealConfirm = false;
  }

  onConfirmLastHint(): void {
    if (this.loadInFlight || !this.currentLetters || !this.currentGameDate || this.lastHintPosition === undefined) {
      return;
    }

    this.hapticService.success();
    // Reveal the last letter
    this.triangleInputValues[this.lastHintPosition] = this.currentLetters[this.lastHintPosition - 1];

    // Save hint to per-date storage
    if (!this.gameStateByDate[this.currentGameDate]) {
      this.gameStateByDate[this.currentGameDate] = { hintsUsed: 0, hintedPositions: [], revealed: false };
    }
    this.gameStateByDate[this.currentGameDate].hintedPositions.push(this.lastHintPosition);
    this.gameStateByDate[this.currentGameDate].hintsUsed++;

    // End the game (similar to reveal all)
    this.setRevealed(true);
    this.persistState();
    this.recordStats(false);
    this.submitted = true;

    this.showLastHintConfirm = false;
    this.lastHintPosition = undefined;
  }

  onCancelLastHint(): void {
    this.showLastHintConfirm = false;
    this.lastHintPosition = undefined;
  }

  get hintsRemaining(): number {
    return this.maxHints - this.hintsUsed;
  }

  // called by the PastDateSelectorComponent (immediate load)
  onDateChosen(date: Date): void {
    this.loaderService.showUntilReady(500);
    this.loadGame(date);
  }

  // helper: return only submissions for the currently loaded game
  get filteredSubmissions() {
    return this.submissions
      .filter((s) => s.date === this.currentGameDate)
      .map((s) => ({ values: s.values, validation: s.validation }));
  }

  get aggregatedValidation(): Record<number, ValidationState> {
    const relevant = this.submissions.filter(
      (s) => s.date === this.currentGameDate
    );
    const latestSubmission = relevant.length > 0 ? relevant[relevant.length - 1] : null;
    const result: Record<number, ValidationState> = {};

    for (let i = 1; i <= this.totalCircles; i++) {
      // 'correct' persists across all submissions (once correct, always correct)
      const hasCorrect = relevant.some((sub) => sub.validation[i] === 'correct');
      // 'wrong-position' and 'present' only apply to the latest submission
      const hasWrongPosition = latestSubmission?.validation[i] === 'wrong-position';
      const hasPresent = latestSubmission?.validation[i] === 'present';

      if (hasCorrect) {
        result[i] = 'correct';
      } else if (hasWrongPosition) {
        result[i] = 'wrong-position';
      } else if (hasPresent) {
        result[i] = 'present';
      } else {
        result[i] = 'none';
      }
    }
    return result;
  }

  get aggregatedCorrectLetters(): Record<number, boolean> {
    const result: Record<number, boolean> = {};
    const locked = this.lockedLetters;
    for (let i = 1; i <= this.totalCircles; i++) {
      // If revealed, all letters are correct
      if (this.revealed) {
        result[i] = true;
      } else if (this.hintedPositions.has(i) || locked[i]) {
        // Hinted and locked positions are also marked as correct
        result[i] = true;
      } else {
        result[i] = this.aggregatedValidation[i] === 'correct';
      }
    }
    return result;
  }

  get hasNoNewInput(): boolean {
    const correctLetters = this.aggregatedCorrectLetters;
    // Check if there are any non-empty values in positions that aren't already correct
    for (let i = 1; i <= this.totalCircles; i++) {
      if (correctLetters[i]) {
        // Skip positions that are already correct
        continue;
      }
      const value = this.triangleInputValues[i];
      if (value && value.trim() !== '') {
        // Found a new letter in a non-correct position
        return false;
      }
    }
    return true;
  }

  get isAllCorrect(): boolean {
    const correctLetters = this.aggregatedCorrectLetters;
    return Object.values(correctLetters).length === this.totalCircles &&
           Object.values(correctLetters).every(v => v === true);
  }

  private launchConfetti(): void {
    this.ngZone.runOutsideAngular(() => {
      const colors = ['#ff6b6b', '#4ecdc4', '#ffe66d', '#a8e6cf', '#6c5ce7', '#fd79a8'];
      const shared = { particleCount: 60, spread: 70, colors, ticks: 200 };

      // Fire from bottom-left corner (mirroring the triangle)
      confetti({ ...shared, origin: { x: 0.1, y: 0.9 }, angle: 60 });
      // Fire from bottom-right corner
      confetti({ ...shared, origin: { x: 0.9, y: 0.9 }, angle: 120 });

      // Second volley with a slight delay
      setTimeout(() => {
        confetti({ ...shared, particleCount: 40, origin: { x: 0.2, y: 0.85 }, angle: 70 });
        confetti({ ...shared, particleCount: 40, origin: { x: 0.8, y: 0.85 }, angle: 110 });
      }, 300);
    });
  }

  private formatDateKey(d: Date): string {
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const yy = String(d.getFullYear()).slice(-2);
    return `${mm}${dd}${yy}`;
  }

  // Share functionality
  shareButtonText = 'Share';

  async onShare(): Promise<void> {
    if (!this.currentGameDate) return;

    this.hapticService.tap();
    const success = await this.shareService.shareResult(
      this.currentGameDate,
      this.filteredSubmissions.length,
      this.currentSize,
      this.revealed,
      this.hintsUsed,
      this.difficulty
    );

    if (success) {
      // Show "Copied!" feedback briefly on web
      this.shareButtonText = 'Copied!';
      setTimeout(() => {
        this.shareButtonText = 'Share';
      }, 2000);
    }
  }
}
